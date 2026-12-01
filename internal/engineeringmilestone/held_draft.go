package engineeringmilestone

import (
 "errors"
 "regexp"
)

// DraftInput is a privacy-filtered outcome, never authority to publish.
type DraftInput struct {
 Claim Claim `json:"claim"`
 MilestoneRef string `json:"milestone_ref"`
 AccountRef string `json:"account_ref"`
 MilestoneID string `json:"milestone_id"`
 ProjectionSHA256 string `json:"projection_sha256"`
}

type HeldDraft struct {
 State string `json:"state"`
 Input DraftInput `json:"input"`
 Public Public `json:"public"`
 ProviderUserID string `json:"provider_user_id"`
 CreatedAtMS int64 `json:"created_at_ms"`
}

var providerPattern = regexp.MustCompile(`^[0-9]{1,30}$`)

func NewHeldDraft(in DraftInput, account, provider string, now int64) (HeldDraft,error) {
 p,d,err:=Project(in.Claim)
 if err!=nil || in.Claim.Kind!="verified_outcome" || !accountPattern.MatchString(account) || in.AccountRef!=account || !providerPattern.MatchString(provider) || !digestPattern.MatchString(in.MilestoneRef) || in.MilestoneID!=EventID(in.MilestoneRef,in.AccountRef,in.Claim.Kind) || in.ProjectionSHA256!=d || now<0 || now>8640000000000000 {
  return HeldDraft{},errors.New("invalid held engineering draft")
 }
 return HeldDraft{State:"held_draft",Input:in,Public:p,ProviderUserID:provider,CreatedAtMS:now},nil
}

// MatchesAdmission cannot establish disclosure authority. It only requires the
// exact stored draft; the trusted producer and admission policy authorize release.
func (d HeldDraft) MatchesAdmission(a Admission,provider string) bool {
 expected,err:=NewHeldDraft(d.Input,a.AccountRef,provider,d.CreatedAtMS)
 return err==nil && d==expected && d.Input.Claim==a.Claim && d.Input.MilestoneRef==a.MilestoneRef && d.Input.MilestoneID==a.EventID && d.Input.ProjectionSHA256==a.ProjectionSHA256
}
