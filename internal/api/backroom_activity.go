package api

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"socialpublisher/internal/backroomactivity"
	"socialpublisher/internal/model"
	"socialpublisher/internal/security"
	"socialpublisher/internal/store"
)

const backroomActivityPath = "/v1/lifecycle/backroom-activity"
const backroomDraftPath = backroomActivityPath + "/drafts"

type backroomActivityTargetKey struct{}

func (s *Server) backroomActivityStore(w http.ResponseWriter, r *http.Request) (store.BackroomActivityStore, bool) {
	username, _ := r.Context().Value(lifecycleUsernameKey{}).(string)
	if !strings.EqualFold(username, "SpawnBackrooms") {
		writeError(w, 409, "lifecycle_account_changed", "The configured X destination has changed.")
		return nil, false
	}
	db, ok := s.Store.(store.BackroomActivityStore)
	if !ok {
		writeError(w, 503, "backroom_activity_unavailable", "Native Backroom activity storage is unavailable.")
	}
	return db, ok
}

func (s *Server) saveBackroomActivityDraft(w http.ResponseWriter, r *http.Request) {
	if !s.Lifecycle.BackroomActivityDraftsEnabled {
		writeError(w, 503, "backroom_activity_drafts_disabled", "Backroom activity draft intake is paused.")
		return
	}
	db, ok := s.backroomActivityStore(w, r)
	if !ok {
		return
	}
	var in backroomactivity.DraftInput
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, 400, "invalid_backroom_activity_draft", "Use the exact disclosure-filtered activity envelope.")
		return
	}
	expected, err := backroomactivity.NewHeldDraft(in, s.Lifecycle.AccountID)
	if err != nil {
		writeError(w, 400, "invalid_backroom_activity_draft", "Use the exact disclosure-filtered activity envelope.")
		return
	}
	saved, err := db.SaveBackroomActivityDraft(r.Context(), s.Lifecycle.Owner, expected)
	if err != nil {
		s.fail(w, err)
		return
	}
	if saved != expected {
		writeError(w, 409, "backroom_activity_draft_changed", "The retained draft differs.")
		return
	}
	writeJSON(w, 200, saved)
}

func (s *Server) loadBackroomActivityDraft(ctx context.Context, db store.BackroomActivityStore, id string) (backroomactivity.HeldDraft, error) {
	saved, err := db.GetBackroomActivityDraft(ctx, s.Lifecycle.Owner, id)
	if err != nil {
		return backroomactivity.HeldDraft{}, err
	}
	expected, err := backroomactivity.NewHeldDraft(saved.Input, s.Lifecycle.AccountID)
	if err != nil || saved != expected || id != saved.Input.EventID {
		return backroomactivity.HeldDraft{}, store.ErrConflict
	}
	return saved, nil
}

func (s *Server) getBackroomActivityDraft(w http.ResponseWriter, r *http.Request) {
	db, ok := s.backroomActivityStore(w, r)
	if !ok {
		return
	}
	id := r.PathValue("event_id")
	if !backroomactivity.ValidDigest(id) {
		writeError(w, 400, "invalid_backroom_activity_draft", "Use the original event ID.")
		return
	}
	saved, err := s.loadBackroomActivityDraft(r.Context(), db, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, saved)
}

// Current producer consent must be observed for a fresh admission as well as
// at dispatch. The service JWT authenticates the producer, not the disclosure.
func (s *Server) requireBackroomActivityRelease(w http.ResponseWriter, r *http.Request, permit model.BackroomActivityPermit, deadline *time.Time) bool {
	g := s.Lifecycle
	if g == nil || !g.BackroomActivityPublishEnabled || g.BackroomActivityAuthority == nil ||
		g.ProviderUserID == "" || permit.AccountRef != g.AccountID || !backroomactivity.ValidPermit(permit) || deadline == nil {
		writeError(w, 503, "backroom_activity_authority_unavailable", "The current release authority is unavailable. The draft remains held.")
		return false
	}
	err := backroomactivity.RequireCurrentRelease(r.Context(), *deadline, s.now, func(ctx context.Context) (bool, error) {
		return g.BackroomActivityAuthority(ctx, permit)
	})
	switch {
	case errors.Is(err, backroomactivity.ErrReleaseHeld):
		writeError(w, 403, "backroom_activity_authority_held", "The exact current release permission is absent. The draft remains held.")
	case errors.Is(err, backroomactivity.ErrReleaseExpired):
		writeError(w, 409, "backroom_activity_release_expired", "The release window expired. The draft remains held.")
	case err != nil:
		writeError(w, 503, "backroom_activity_authority_unavailable", "The current release authority is unavailable. The draft remains held.")
	default:
		return true
	}
	return false
}

func (s *Server) createBackroomActivityAdmission(w http.ResponseWriter, r *http.Request) {
	g := s.Lifecycle
	if !g.BackroomActivityPublishEnabled {
		writeError(w, 503, "backroom_activity_publish_disabled", "Backroom activity publication is paused.")
		return
	}
	db, ok := s.backroomActivityStore(w, r)
	if !ok {
		return
	}
	var received bytes.Buffer
	originalBody := r.Body
	defer originalBody.Close()
	r.Body = io.NopCloser(io.TeeReader(originalBody, &received))
	var in backroomactivity.Admission
	if err := decodeJSON(w, r, &in); err != nil || !in.Valid(g.AccountID) {
		writeError(w, 400, "invalid_backroom_activity_admission", "Use the exact cleared activity admission.")
		return
	}
	hash := security.Hash(received.String())
	key := lifecycleKey(in.EventID)
	if original, err := s.Store.LookupIdempotency(r.Context(), g.Owner, key, hash); err == nil {
		if len(original.Targets) != 1 || original.Targets[0].BackroomActivity == nil || original.Targets[0].BackroomActivity.Permit != in.Permit(hash) {
			writeError(w, 409, "backroom_activity_admission_changed", "The original activity admission differs.")
			return
		}
		w.Header().Set("Idempotency-Replayed", "true")
		writeJSON(w, 200, original)
		return
	} else if !errors.Is(err, store.ErrNotFound) {
		s.fail(w, err)
		return
	}
	if now := s.now(); !in.Deadline().After(now) || in.Deadline().Sub(now).Hours() > 24 {
		writeError(w, 400, "invalid_publication_window", "The cleared publication window has expired or is larger than 24 hours.")
		return
	}
	draft, err := s.loadBackroomActivityDraft(r.Context(), db, in.EventID)
	if err != nil {
		s.fail(w, err)
		return
	}
	if in.TextSHA256 != draft.TextSHA256 || (draft.Input.Kind == "correction" && in.ParentEventID == nil) || (draft.Input.Kind == "room_opened" && in.ParentEventID != nil) {
		writeError(w, 409, "backroom_activity_draft_required", "Release must match the original held draft and thread.")
		return
	}
	deadline := in.Deadline()
	if !s.requireBackroomActivityRelease(w, r, in.Permit(hash), &deadline) {
		return
	}
	target := model.TargetRequest{AccountID: g.AccountID, PublishBefore: &deadline}
	if in.ParentEventID != nil {
		parent, err := s.loadBackroomActivityDraft(r.Context(), db, *in.ParentEventID)
		post, postErr := db.GetBackroomActivityPost(r.Context(), g.Owner, *in.ParentEventID)
		a, accountErr := s.Store.GetAccount(r.Context(), g.Owner, g.AccountID)
		if err != nil || postErr != nil || accountErr != nil || !backroomactivity.ConfirmedParent(draft, parent, post, a) {
			writeError(w, 409, "backroom_activity_parent_unconfirmed", "Publish only after the exact original post is confirmed.")
			return
		}
		target.ReplyToPostID = post.ID
	}
	r.Header.Set("Idempotency-Key", key)
	ctx := context.WithValue(r.Context(), lifecycleHashKey{}, hash)
	ctx = context.WithValue(ctx, engineeringMilestoneAccountKey{}, true)
	ctx = context.WithValue(ctx, backroomActivityTargetKey{}, &model.BackroomActivityTarget{Permit: in.Permit(hash),
		WorkRef: draft.Input.WorkRef, ParentEventID: in.ParentEventID})
	s.createPostRequest(w, r.WithContext(ctx), model.CreatePostRequest{Text: draft.Text, Targets: []model.TargetRequest{target}})
}
