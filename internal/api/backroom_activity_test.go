package api

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"socialpublisher/internal/backroomactivity"
	"socialpublisher/internal/model"
	"socialpublisher/internal/security"
	"socialpublisher/internal/store"
)

type activityAPIStore struct {
	*apiStore
	draft backroomactivity.HeldDraft
}

func (s *activityAPIStore) SaveBackroomActivityDraft(_ context.Context, owner model.Principal, draft backroomactivity.HeldDraft) (backroomactivity.HeldDraft, error) {
	if owner != s.owner {
		return backroomactivity.HeldDraft{}, store.ErrNotFound
	}
	if s.draft.State != "" && s.draft != draft {
		return backroomactivity.HeldDraft{}, store.ErrIdempotency
	}
	s.draft = draft
	return draft, nil
}

func (s *activityAPIStore) GetBackroomActivityDraft(_ context.Context, owner model.Principal, id string) (backroomactivity.HeldDraft, error) {
	if owner != s.owner || id != s.draft.Input.EventID {
		return backroomactivity.HeldDraft{}, store.ErrNotFound
	}
	return s.draft, nil
}

func (s *activityAPIStore) GetBackroomActivityPost(context.Context, model.Principal, string) (model.Post, error) {
	return model.Post{}, store.ErrNotFound
}

func TestBackroomActivityDraftAndAdmissionAreSeparate(t *testing.T) {
	server, base, adapter, service, ordinary := lifecycleFixture(t)
	base.account.Identity.Username = "SpawnBackrooms"
	store := &activityAPIStore{apiStore: base}
	server.Store = store
	http := server.Handler()

	in := backroomactivity.DraftInput{Schema: backroomactivity.Schema, WorkRef: backroomactivity.Digest("work"),
		SourceSHA256: backroomactivity.Digest("committed event"), AccountRef: base.account.ID, Kind: "work_started",
		Room: "Delta Star", Summary: "Started the retained proof check.", URL: "https://spawnbackrooms.com/research/delta-star"}
	in.EventID = in.EventKey()
	rawDraft, _ := json.Marshal(in)
	draft, _ := backroomactivity.NewHeldDraft(in, in.AccountRef)
	admission := backroomactivity.Admission{EventID: in.EventID, AccountRef: in.AccountRef, TextSHA256: draft.TextSHA256,
		PolicySHA256: backroomactivity.Digest("owner disclosure"), ExpiresAtMS: server.now().Add(time.Minute).UnixMilli()}
	raw, _ := json.Marshal(admission)
	admit := backroomActivityPath + "/admissions"
	receipt := "/v1/lifecycle/receipts/" + in.EventID + "?request_hash=" + security.Hash(string(raw))
	if response := req(http, "POST", backroomDraftPath, string(rawDraft), service); response.Code != 503 {
		t.Fatal("default draft gate", response.Code)
	}
	server.Lifecycle.BackroomActivityDraftsEnabled = true
	if response := req(http, "POST", backroomDraftPath, string(rawDraft), ordinary); response.Code != 401 {
		t.Fatal("ordinary account reached service", response.Code)
	}
	first := req(http, "POST", backroomDraftPath, string(rawDraft), service)
	replay := req(http, "POST", backroomDraftPath, string(rawDraft), service)
	if first.Code != 200 || first.Body.String() != replay.Body.String() || base.created != 0 || adapter.caps != 0 {
		t.Fatalf("draft touched queue/provider or changed %d %d", first.Code, replay.Code)
	}
	server.Lifecycle.BackroomActivityDraftsEnabled = false
	if response := req(http, "GET", backroomDraftPath+"/"+in.EventID, "", service); response.Body.String() != first.Body.String() {
		t.Fatal("original draft unavailable with intake closed")
	}
	if response := req(http, "POST", admit, string(raw), service); response.Code != 503 {
		t.Fatal("default public gate", response.Code)
	}
	server.Lifecycle.BackroomActivityPublishEnabled = true
	if response := req(http, "POST", admit, strings.Replace(string(raw), draft.TextSHA256, backroomactivity.Digest("changed"), 1), service); response.Code != 409 || base.created != 0 {
		t.Fatal("changed draft entered queue", response.Code)
	}
	if response := req(http, "POST", admit, string(raw), service); response.Code != 503 || base.created != 0 || adapter.caps != 0 {
		t.Fatal("missing release authority admitted work", response.Code)
	}
	permit := admission.Permit(security.Hash(string(raw)))
	checks := 0
	decision := func(context.Context) (bool, error) { return false, nil }
	server.Lifecycle.BackroomActivityAuthority = func(ctx context.Context, got model.BackroomActivityPermit) (bool, error) {
		if got != permit { t.Fatal("wrong exact permit", got) }
		checks++
		return decision(ctx)
	}
	if response := req(http, "POST", admit, string(raw), service); response.Code != 403 || base.created != 0 || adapter.caps != 0 || checks != 1 {
		t.Fatal("held draft entered queue or provider", response.Code)
	}
	decision = func(context.Context) (bool, error) { return true, errors.New("fixture authority unavailable") }
	if response := req(http, "POST", admit, string(raw), service); response.Code != 503 || base.created != 0 || checks != 2 {
		t.Fatal("unavailable authority admitted work", response.Code)
	}
	// Permission withdrawal during destination validation must be caught at
	// the final queue boundary, even after initial consent was affirmed.
	decision = func(context.Context) (bool, error) { return checks == 3, nil }
	if response := req(http, "POST", admit, string(raw), service); response.Code != 403 || base.created != 0 || checks != 4 || adapter.caps == 0 {
		t.Fatal("withdrawn authority entered queue", response.Code, checks)
	}
	decision = func(context.Context) (bool, error) { return true, nil }
	if response := req(http, "POST", admit, string(raw), service); response.Code != 201 || base.created != 1 || checks != 6 {
		t.Fatalf("exact admission failed: %d %s", response.Code, response.Body.String())
	}
	if base.post.Targets[0].Content.Text != draft.Text ||
		base.post.Targets[0].BackroomActivity.Permit.AdmissionSHA256 != backroomactivity.Digest(string(raw)) {
		t.Fatal("exact copy or private permit changed")
	}
	// Exact original receipt recovery is read-only; it is not a new release.
	server.Lifecycle.BackroomActivityAuthority = nil
	if response := req(http, "POST", admit, string(raw), service); response.Code != 200 || base.created != 1 || checks != 6 {
		t.Fatal("original was not replayed", response.Code)
	}
	server.Lifecycle.BackroomActivityPublishEnabled = false
	if response := req(http, "GET", receipt, "", service); response.Code != 200 || strings.Contains(response.Body.String(), "backroom_activity") {
		t.Fatal("original receipt/readback or privacy regressed", response.Code)
	}
}

func TestActivityEvidenceUsesDedicatedServiceAndNativeCapability(t *testing.T) {
	server, base, _, service, ordinary := lifecycleFixture(t)
	base.account.Identity.Username = "SpawnBackrooms"
	server.Store = &activityAPIStore{apiStore: base}
	handler := server.Handler()
	url := backroomDraftPath + "/" + backroomactivity.Digest("event") + "/evidence"
	body := `{"review_sha256":"` + backroomactivity.Digest("review") + `"}`
	if response := req(handler, "POST", url, body, ordinary); response.Code != 401 {
		t.Fatal("ordinary token accepted at evidence intake", response.Code)
	}
	if response := req(handler, "POST", url, body, service); response.Code != 503 || !strings.Contains(response.Body.String(), "backroom_activity_drafts_disabled") {
		t.Fatal("paused draft intake should also pause evidence attachment", response.Body.String())
	}
	server.Lifecycle.BackroomActivityDraftsEnabled = true
	for _, method := range []string{"GET", "POST"} {
		if response := req(handler, method, url, body, service); response.Code != 503 || !strings.Contains(response.Body.String(), "backroom_activity_evidence_unavailable") {
			t.Fatal("store without an evidence receiver must hold the operation", response.Body.String())
		}
	}
}
