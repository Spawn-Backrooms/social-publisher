package backroomactivity

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"socialpublisher/internal/model"
	"socialpublisher/internal/security"
)

func TestPublisherBackroomActivityWire(t *testing.T) {
	raw, err := os.ReadFile("../../docs/backroom-activity-v1.vector.json")
	if err != nil {
		t.Fatal(err)
	}
	var vector struct {
		Draft         DraftInput                   `json:"draft"`
		Held          HeldDraft                    `json:"held"`
		AdmissionWire string                       `json:"admission_wire"`
		RequestHash   string                       `json:"request_hash"`
		Permit        model.BackroomActivityPermit `json:"permit"`
	}
	if err = json.Unmarshal(raw, &vector); err != nil {
		t.Fatal(err)
	}
	draft, err := NewHeldDraft(vector.Draft, vector.Draft.AccountRef)
	if err != nil || draft != vector.Held {
		t.Fatalf("fixture projection changed: %v", err)
	}
	var admission Admission
	if err := json.Unmarshal([]byte(vector.AdmissionWire), &admission); err != nil || !admission.Valid(draft.Input.AccountRef) {
		t.Fatalf("fixture admission rejected: %v", err)
	}
	if security.Hash(vector.AdmissionWire) != vector.RequestHash || admission.Permit(vector.RequestHash) != vector.Permit {
		t.Fatal("exact admission digest changed")
	}

	for _, value := range []string{
		strings.Replace(vector.AdmissionWire, "\"parent_event_id\":null,", "", 1),
		strings.Replace(vector.AdmissionWire, "\"parent_event_id\":null,", "\"parent_event_id\":null,\"parent_event_id\":null,", 1),
		strings.Replace(vector.AdmissionWire, "\"parent_event_id\"", "\"Parent_Event_ID\"", 1),
	} {
		if err := json.Unmarshal([]byte(value), &admission); err == nil {
			t.Fatal("accepted an ambiguous or missing field")
		}
	}
	for _, url := range []string{"https://spawnbackrooms.com.evil.test/research", "https://spawnbackrooms.com/@next?token=test",
		"https://spawnbackrooms.com/%2fexternal", "https://spawnbackrooms.com/research#private", "https://someone@spawnbackrooms.com/research"} {
		invalid := vector.Draft
		invalid.URL = url
		if _, err := NewHeldDraft(invalid, invalid.AccountRef); err == nil {
			t.Fatalf("accepted unsafe URL %s", url)
		}
	}
	for _, text := range []string{"private\nfield", "\u202eSpoofed", strings.Repeat("語", 110)} {
		invalid := vector.Draft
		invalid.Summary = text
		if _, err := NewHeldDraft(invalid, invalid.AccountRef); err == nil {
			t.Fatalf("accepted unsafe text %q", text)
		}
	}
}
