package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"testing"

	"socialpublisher/internal/backroomactivity"
)

type activityCall func(method, path string, body []byte, status int) *httptest.ResponseRecorder

const draftPath = "/v1/lifecycle/backroom-activity/drafts"

func fixtureReviewRefs(t *testing.T) map[string]string {
	t.Helper()
	var reviewRefs map[string]string
	if raw := os.Getenv("SPAWN_LOCAL_ACTIVITY_REVIEW_REFS"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &reviewRefs); err != nil {
			t.Fatal(err)
		}
	}

	return reviewRefs
}

func reviewBody(t *testing.T, reviewRefs map[string]string, key string) []byte {
	t.Helper()
	ref := reviewRefs[key]
	if !backroomactivity.ValidDigest(ref) {
		t.Fatal("invalid review fixture", key)
	}
	raw, _ := json.Marshal(backroomactivity.EvidenceRequest{ReviewSHA256: ref})
	return raw
}

func checkFixtureReview(t *testing.T, reviewRefs map[string]string, label string, d backroomactivity.HeldDraft, call activityCall, control func(string), reopen func()) string {
	t.Helper()
	evidencePath := draftPath + "/" + d.Input.EventID + "/evidence"

	call("GET", evidencePath, nil, 404)
	if label == "cancel" {
		call("POST", evidencePath, []byte(`{"review_sha256":"irrelevant","trusted":true}`), 400)
		for _, key := range []string{"bad_signature", "bad_opening", "wrong_text", "rejected", "other_owner", "withdrawn"} {
			call("POST", evidencePath, reviewBody(t, reviewRefs, key), 409)
		}
		call("GET", evidencePath, nil, 404)
		control("drop-evidence")
		call("POST", evidencePath, reviewBody(t, reviewRefs, label), -1)
		reopen()
	}
	attached := call("POST", evidencePath, reviewBody(t, reviewRefs, label), 200).Body.String()
	var evidence backroomactivity.HeldEvidence
	if err := json.Unmarshal([]byte(attached), &evidence); err != nil || !evidence.Matches(d) || evidence.ReviewSHA256 != reviewRefs[label] {
		t.Fatal("incorrect attachment", err)
	}
	if call("GET", evidencePath, nil, 200).Body.String() != attached {
		t.Fatal("historical attachment changed")
	}
	call("POST", evidencePath, reviewBody(t, reviewRefs, "wrong_text"), 409)

	return attached
}

func checkFinalFixtureReview(t *testing.T, reviewRefs map[string]string, label string, in backroomactivity.DraftInput, attached string, call activityCall) {
	t.Helper()
	evidencePath := draftPath + "/" + in.EventID + "/evidence"

	if call("GET", evidencePath, nil, 200).Body.String() != attached {
		t.Fatal("attachment changed after recovery")
	}
	if label == "uncertain" {
		in.Summary = "Revised synthetic output"
		in.SourceSHA256 = backroomactivity.Digest("revised reviewed output")
		in.EventID = in.EventKey()
		modified, _ := json.Marshal(in)
		call("POST", draftPath, modified, 200)
		revised := draftPath + "/" + in.EventID + "/evidence"
		call("POST", revised, reviewBody(t, reviewRefs, "uncertain"), 409)
		call("GET", revised, nil, 404)
		call("POST", revised, reviewBody(t, reviewRefs, "revision"), 200)
	}
}
