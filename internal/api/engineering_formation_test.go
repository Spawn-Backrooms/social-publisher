package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"socialpublisher/internal/security"
)

func TestEngineeringFormationHeldPreview(t *testing.T) {
	s, db, ad, service, requester := lifecycleFixture(t)
	db.account.Identity.Username = "SpawnBackrooms"
	h := s.Handler()
	path := "/v1/lifecycle/previews/engineering-formation"
	body := `{"schema":"spawn.engineering-formation.v1","evidence_sha256":"sha256:` + strings.Repeat("a", 64) + `"}`
	before := ad.caps
	first := req(h, "POST", path, body, service)
	if first.Code != http.StatusOK {
		t.Fatal(first.Code, first.Body.String())
	}
	var receipt struct {
		State    string          `json:"state"`
		Public   json.RawMessage `json:"public"`
		Evidence string          `json:"evidence_sha256"`
		Digest   string          `json:"projection_sha256"`
	}
	if err := json.Unmarshal(first.Body.Bytes(), &receipt); err != nil {
		t.Fatal(err)
	}
	if receipt.State != "held_preview" || receipt.Digest != "sha256:"+security.Hash(string(receipt.Public)) || receipt.Evidence != "sha256:"+strings.Repeat("a", 64) {
		t.Fatal("invalid private receipt", first.Body.String())
	}
	var projection map[string]string
	if err := json.Unmarshal(receipt.Public, &projection); err != nil {
		t.Fatal(err)
	}
	if len(projection) != 2 || projection["destination"] != "@SpawnBackrooms" || !strings.HasPrefix(projection["text"], "We created SPAWN Engineering,") || strings.Contains(string(receipt.Public), receipt.Evidence) {
		t.Fatal("unexpected public projection", string(receipt.Public))
	}
	second := req(h, "POST", path, body, service)
	if second.Code != 200 || second.Body.String() != first.Body.String() {
		t.Fatal("changed preview on replay")
	}
	if w := req(h, "POST", path, body, requester); w.Code != 401 {
		t.Fatal("requester reached preview", w.Code)
	}
	if w := req(h, "POST", path, strings.Replace(body, `"schema":`, `"room_id":"private","schema":`, 1), service); w.Code != 400 {
		t.Fatal("private input accepted", w.Code)
	}
	if w := req(h, "POST", path, strings.Replace(body, "sha256:", "invalid:", 1), service); w.Code != 400 {
		t.Fatal("invalid evidence reference", w.Code)
	}
	if w := req(h, "POST", "/v1/lifecycle/events", body, service); w.Code != 400 {
		t.Fatal("preview entered event creation", w.Code)
	}
	db.account.Identity.Username = "other"
	if w := req(h, "POST", path, body, service); w.Code != 409 {
		t.Fatal("wrong destination", w.Code)
	}
	if db.created != 0 || db.post != nil || ad.caps != before {
		t.Fatal("a preview admitted publication or contacted the provider")
	}
}
