package api

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strings"
	"time"

	"socialpublisher/internal/engineeringmilestone"
	"socialpublisher/internal/model"
	"socialpublisher/internal/security"
	"socialpublisher/internal/store"
)

type engineeringMilestoneAccountKey struct{}

func engineeringMilestoneAccount(a model.Account, g *LifecycleGrant) bool {
	return g != nil && a.ID == g.AccountID && a.Owner == g.Owner && a.Platform == model.X && a.Status == "active" && a.Identity.ID == g.ProviderUserID && strings.EqualFold(a.Identity.Username, "SpawnBackrooms")
}

func (s *Server) previewEngineeringMilestone(w http.ResponseWriter, r *http.Request) {
	username, _ := r.Context().Value(lifecycleUsernameKey{}).(string)
	if !strings.EqualFold(username, "SpawnBackrooms") {
		writeError(w, 409, "lifecycle_account_changed", "The configured X destination has changed.")
		return
	}
	var claim engineeringmilestone.Claim
	if err := decodeJSON(w, r, &claim); err != nil {
		writeError(w, 400, "invalid_engineering_milestone", "Use the reviewed milestone claim.")
		return
	}
	public, digest, err := engineeringmilestone.Project(claim)
	if err != nil {
		writeError(w, 400, "invalid_engineering_milestone", "Use the reviewed milestone claim.")
		return
	}
	writeJSON(w, 200, map[string]any{"state": "held_preview", "public": public, "projection_sha256": digest, "evidence_sha256": claim.EvidenceSHA256})
}

// Only the trusted lifecycle producer can present the immutable disclosure
// receipt. It verifies the actual source and both owners' disclosure authority;
// a digest by itself is not owner consent. The service token and separate
// default-off release gate are mandatory. This reuses the native queue and
// existing receipt/reconciliation routes, never calls X directly.
func (s *Server) createEngineeringMilestone(w http.ResponseWriter, r *http.Request) {
	g := s.Lifecycle
	if g == nil || !g.EngineeringMilestonesEnabled {
		writeError(w, 503, "engineering_milestones_disabled", "Engineering milestone admission is paused.")
		return
	}
	username, _ := r.Context().Value(lifecycleUsernameKey{}).(string)
	if !strings.EqualFold(username, "SpawnBackrooms") {
		writeError(w, 409, "lifecycle_account_changed", "The configured X destination has changed.")
		return
	}
	var received bytes.Buffer
	originalBody := r.Body
	defer originalBody.Close()
	r.Body = io.NopCloser(io.TeeReader(originalBody, &received))
	var in engineeringmilestone.Admission
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, 400, "invalid_engineering_milestone", "Use the exact cleared milestone envelope.")
		return
	}
	public, err := engineeringmilestone.ValidateAdmission(in, g.AccountID)
	if err != nil {
		writeError(w, 400, "invalid_engineering_milestone", "Use the exact cleared milestone envelope.")
		return
	}
	if in.Claim.Kind=="verified_outcome" {
		db,ok:=s.Store.(store.EngineeringDraftStore)
		if !ok {writeError(w,503,"engineering_drafts_unavailable","Native held draft storage is unavailable.");return}
		draft,e:=db.GetEngineeringDraft(r.Context(),g.Owner,in.EventID)
		if e!=nil || !draft.MatchesAdmission(in,g.ProviderUserID) {writeError(w,409,"engineering_draft_required","Release must match the original held draft.");return}
	}
	// Same semantic original, exact wire hash. Consent/copy changes conflict;
	// a lost response is recovered through the original receipt, not a new key.
	r.Header.Set("Idempotency-Key", lifecycleKey(in.EventID))
	ctx := context.WithValue(r.Context(), lifecycleHashKey{}, security.Hash(received.String()))
	ctx = context.WithValue(ctx, engineeringMilestoneAccountKey{}, true)
	deadline := time.UnixMilli(in.ExpiresAtMS).UTC()
	s.createPostRequest(w, r.WithContext(ctx), model.CreatePostRequest{
		Text: public.Text, Targets: []model.TargetRequest{{AccountID: g.AccountID, PublishBefore: &deadline}},
	})
}
