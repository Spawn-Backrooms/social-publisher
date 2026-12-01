package api

import (
	"encoding/json"
	"context"
	"socialpublisher/internal/model"
	"socialpublisher/internal/store"
	"strings"
	"testing"
	"time"

	"socialpublisher/internal/engineeringmilestone"
	"socialpublisher/internal/security"
)

type draftAPIStore struct { *apiStore; draft *engineeringmilestone.HeldDraft }
func (s *draftAPIStore) SaveEngineeringDraft(_ context.Context,p model.Principal,d engineeringmilestone.HeldDraft)(engineeringmilestone.HeldDraft,error){
 if p!=s.owner{return engineeringmilestone.HeldDraft{},store.ErrNotFound}
 if s.draft!=nil {if s.draft.Input!=d.Input || s.draft.ProviderUserID!=d.ProviderUserID {return engineeringmilestone.HeldDraft{},store.ErrIdempotency};return *s.draft,nil}
 s.draft=&d;return d,nil
}
func (s *draftAPIStore) GetEngineeringDraft(_ context.Context,p model.Principal,id string)(engineeringmilestone.HeldDraft,error){
 if p!=s.owner||s.draft==nil||s.draft.Input.MilestoneID!=id{return engineeringmilestone.HeldDraft{},store.ErrNotFound};return *s.draft,nil
}
func TestEngineeringMilestoneAdmissionUsesNativeQueue(t *testing.T) {
	s, db, ad, service, requester := lifecycleFixture(t)
	db.account.Identity.Username = "SpawnBackrooms"
	s.Store=&draftAPIStore{apiStore:db}
	h := s.Handler()
	path := "/v1/lifecycle/engineering-milestones"
	claim := engineeringmilestone.Claim{Schema: engineeringmilestone.Schema, Kind: "verified_outcome", Verdict: "pass", EvidenceSHA256: engineeringmilestone.Digest("private proof")}
	p, projection, err := engineeringmilestone.Project(claim)
	if err != nil { t.Fatal(err) }
	in := engineeringmilestone.Admission{Claim: claim, MilestoneRef: engineeringmilestone.Digest("original"), AccountRef: db.account.ID, ConsentSHA256: engineeringmilestone.Digest("signed clearance"), ProjectionSHA256: projection, ExpiresAtMS: time.Now().Add(time.Hour).UnixMilli()}
	in.EventID = engineeringmilestone.EventID(in.MilestoneRef, in.AccountRef, in.Claim.Kind)
	raw, _ := json.Marshal(in)
	before := ad.caps
	if w := req(h, "POST", path, string(raw), service); w.Code != 503 { t.Fatal("gate default", w.Code) }
	s.Lifecycle.EngineeringMilestonesEnabled = true
	if w := req(h, "POST", path, string(raw), requester); w.Code != 401 { t.Fatal("requester reached service", w.Code) }
	claimRaw, _ := json.Marshal(claim)
	if w := req(h, "POST", "/v1/lifecycle/previews/engineering-milestone", string(claimRaw), service); w.Code != 200 || db.created != 0 || ad.caps != before { t.Fatal("preview admitted work", w.Code) }
	if w := req(h, "POST", path, strings.Replace(string(raw), "\"claim\":", "\"private_room\":\"secret\",\"claim\":", 1), service); w.Code != 400 { t.Fatal("private field accepted", w.Code) }
	if w := req(h, "POST", path, string(raw), service); w.Code != 409 || db.created!=0 {t.Fatal("admission without draft",w.Code)}
	draft:=engineeringmilestone.DraftInput{Claim:claim,MilestoneRef:in.MilestoneRef,AccountRef:in.AccountRef,MilestoneID:in.EventID,ProjectionSHA256:projection}
	draftRaw,_:=json.Marshal(draft)
	if w:=req(h,"POST",engineeringDraftPath,string(draftRaw),service);w.Code!=503{t.Fatal("draft gate",w.Code)}
	s.Lifecycle.EngineeringDraftsEnabled=true
	s.Lifecycle.EngineeringMilestonesEnabled=false
	if w:=req(h,"POST",engineeringDraftPath,string(draftRaw),requester);w.Code!=401{t.Fatal("foreign caller",w.Code)}
	first:=req(h,"POST",engineeringDraftPath,string(draftRaw),service)
	if first.Code!=200||db.created!=0||ad.caps!=before{t.Fatal("draft contacted provider/queue",first.Code)}
	second:=req(h,"POST",engineeringDraftPath,string(draftRaw),service)
	if second.Code!=200||second.Body.String()!=first.Body.String(){t.Fatal("draft replay changed")}
	read:=req(h,"GET",engineeringDraftPath+"/"+in.EventID,"",service)
	if read.Code!=200||read.Body.String()!=first.Body.String(){t.Fatal("draft readback changed")}
	s.Lifecycle.EngineeringMilestonesEnabled=true
	if w := req(h, "POST", path, string(raw), service); w.Code != 201 { t.Fatal("admission", w.Code, w.Body.String()) }
	if db.created != 1 || db.post.Targets[0].Content.Text != p.Text || strings.Contains(p.Text, claim.EvidenceSHA256) { t.Fatal("unexpected post") }
	if w := req(h, "POST", path, string(raw), service); w.Code != 200 || db.created != 1 { t.Fatal("duplicate original", w.Code) }
	changed := in
	changed.ConsentSHA256 = engineeringmilestone.Digest("other consent")
	changedRaw, _ := json.Marshal(changed)
	if w := req(h, "POST", path, string(changedRaw), service); w.Code < 400 || db.created != 1 { t.Fatal("changed original accepted", w.Code) }
	if w := req(h, "GET", "/v1/lifecycle/receipts/"+in.EventID+"?request_hash="+security.Hash(string(raw)), "", service); w.Code != 200 || db.created != 1 { t.Fatal("receipt lookup", w.Code) }
}
