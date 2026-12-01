package engineeringmilestone

import (
 "encoding/json"
 "strings"
 "testing"
)

func fixtureDraftInput() DraftInput {
 c:=Claim{Schema:Schema,Kind:"verified_outcome",Verdict:"pass",EvidenceSHA256:Digest("verified result")}
 ref:=Digest("original")
 _,d,_:=Project(c)
 return DraftInput{Claim:c,MilestoneRef:ref,AccountRef:"acct-x",MilestoneID:EventID(ref,"acct-x",c.Kind),ProjectionSHA256:d}
}
func TestHeldDraftNoConsentOrDelivery(t *testing.T) {
 in:=fixtureDraftInput()
 d,err:=NewHeldDraft(in,"acct-x","42",123)
 if err!=nil || d.State!="held_draft" || d.Input!=in || d.CreatedAtMS!=123 || d.ProviderUserID!="42" { t.Fatal(d,err) }
 raw,_:=json.Marshal(d)
 for _,bad:=range []string{"consent_sha256","publish_at","assignment_id","findings","remote_id"} { if strings.Contains(string(raw),bad) {t.Fatal("unexpected data",bad)} }
 if !strings.Contains(d.Public.Text,"passing verdict") || strings.Contains(d.Public.Text,in.Claim.EvidenceSHA256) { t.Fatal(d.Public) }
}
func TestDraftPinsAndExactAdmission(t *testing.T) {
 in:=fixtureDraftInput();d,_:=NewHeldDraft(in,"acct-x","42",123)
 a:=Admission{Claim:in.Claim,MilestoneRef:in.MilestoneRef,AccountRef:in.AccountRef,EventID:in.MilestoneID,ProjectionSHA256:in.ProjectionSHA256,ConsentSHA256:Digest("clearance"),ExpiresAtMS:999}
 if !d.MatchesAdmission(a,"42") {t.Fatal("same draft rejected")}
 if d.MatchesAdmission(a,"43") {t.Fatal("provider changed")}
 a.Claim.Verdict="fail"; if d.MatchesAdmission(a,"42") {t.Fatal("changed verdict accepted")}
 for _,change:=range []func(*DraftInput){func(x *DraftInput){x.MilestoneID=Digest("other")},func(x *DraftInput){x.AccountRef="other"},func(x *DraftInput){x.ProjectionSHA256=Digest("other")},func(x *DraftInput){x.Claim.Verdict="pending"}} {b:=in;change(&b);if _,err:=NewHeldDraft(b,"acct-x","42",123);err==nil {t.Fatal("bad draft accepted",b)}}
}
