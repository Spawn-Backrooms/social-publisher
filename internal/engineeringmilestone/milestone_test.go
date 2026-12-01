package engineeringmilestone

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestFixedProjectionAndPrivacy(t *testing.T) {
	for _, verdict := range []string{"pass", "fail", "inconclusive"} {
		claim := Claim{Schema: Schema, Kind: "verified_outcome", Verdict: verdict, EvidenceSHA256: "sha256:" + strings.Repeat("a", 64)}
		p, digest, err := Project(claim)
		if err != nil || p.Destination != "@SpawnBackrooms" || !strings.Contains(p.Text, map[string]string{"pass": "passing verdict", "fail": "failing verdict", "inconclusive": "inconclusive verdict"}[verdict]) || strings.Contains(p.Text, claim.EvidenceSHA256) || len(p.Text) > 280 {
			t.Fatalf("unexpected projection: %+v %v", p, err)
		}
		raw, _ := json.Marshal(p)
		if digest != Digest(string(raw)) {
			t.Fatal("projection digest mismatch")
		}
	}
}
func TestInvalidClaims(t *testing.T) {
	for _, c := range []Claim{{Schema: Schema, Kind: "verified_outcome", Verdict: "pass"}, {Schema: Schema, Kind: "formation", Verdict: "pass", EvidenceSHA256: Digest("proof")}, {Schema: Schema, Kind: "verified_outcome", Verdict: "pending", EvidenceSHA256: Digest("proof")}, {Schema: Schema, Kind: "private_submission", EvidenceSHA256: Digest("proof")}} {
		if _, _, err := Project(c); err == nil {
			t.Fatal("accepted invalid claim", c)
		}
	}
}
func TestAdmissionPinsAndStableOriginal(t *testing.T) {
	c := Claim{Schema: Schema, Kind: "verified_outcome", Verdict: "pass", EvidenceSHA256: Digest("proof")}
	p, d, _ := Project(c)
	a := Admission{Claim: c, MilestoneRef: Digest("opaque-original"), AccountRef: "acct-x", ConsentSHA256: Digest("cleared"), ProjectionSHA256: d, ExpiresAtMS: 200000}
	a.EventID = EventID(a.MilestoneRef, a.AccountRef, a.Claim.Kind)
	got, err := ValidateAdmission(a, "acct-x")
	if err != nil || got != p {
		t.Fatal(got, err)
	}
	for _, change := range []func(*Admission){func(x *Admission) { x.AccountRef = "foreign" }, func(x *Admission) { x.ConsentSHA256 = "" }, func(x *Admission) { x.ProjectionSHA256 = Digest("wrong") }, func(x *Admission) { x.EventID = Digest("different") }, func(x *Admission) { x.ExpiresAtMS = 0 }, func(x *Admission) { x.Claim.Verdict = "fail" }} {
		b := a
		change(&b)
		if _, err := ValidateAdmission(b, "acct-x"); err == nil {
			t.Fatal("accepted changed pin", b)
		}
	}
	b := a
	b.ConsentSHA256 = Digest("new consent")
	if EventID(b.MilestoneRef, b.AccountRef, b.Claim.Kind) != a.EventID {
		t.Fatal("consent rotation must not create a new publication slot")
	}
}
func TestFormationIsSeparateFromOutcome(t *testing.T) {
	c := Claim{Schema: Schema, Kind: "formation", EvidenceSHA256: Digest("formation evidence")}
	p, _, e := Project(c)
	if e != nil || !strings.HasPrefix(p.Text, "We created SPAWN Engineering,") {
		t.Fatal(p, e)
	}
	if EventID(Digest("root"), "acct-x", "formation") == EventID(Digest("root"), "acct-x", "verified_outcome") {
		t.Fatal("colliding milestone kinds")
	}
}
