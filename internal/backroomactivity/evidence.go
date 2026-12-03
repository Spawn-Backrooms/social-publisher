package backroomactivity

import "encoding/json"

// HeldEvidence retains authenticated origin and the local review of an exact
// held draft. The review and signed source are kept by its evidence owner.
type HeldEvidence struct {
	Schema         string `json:"schema"`
	EventID        string `json:"event_id"`
	AccountRef     string `json:"account_ref"`
	SourceSHA256   string `json:"source_sha256"`
	TextSHA256     string `json:"text_sha256"`
	ReviewSHA256   string `json:"review_sha256"`
	ReviewerID     string `json:"reviewer_id"`
	SelectionID    string `json:"selection_id"`
	ReleaseID      string `json:"release_id"`
	ManifestSHA256 string `json:"manifest_sha256"`
	KeyEpoch       int64  `json:"key_epoch"`
	PolicyEpoch    int64  `json:"policy_epoch"`
}

type EvidenceRequest struct {
	ReviewSHA256 string `json:"review_sha256"`
}

func (e *EvidenceRequest) UnmarshalJSON(raw []byte) error {
	if err := consumeFields(raw, "review_sha256"); err != nil {
		return err
	}
	type wire EvidenceRequest
	return json.Unmarshal(raw, (*wire)(e))
}

func (e HeldEvidence) Matches(d HeldDraft) bool {
	return e.Schema == "spawn.publisher.held-origin.v1" && e.EventID == d.Input.EventID && e.AccountRef == d.Input.AccountRef &&
		e.TextSHA256 == d.TextSHA256 && e.SourceSHA256 == d.Input.SourceSHA256 && ValidDigest(e.ReviewSHA256) &&
		ValidDigest(e.ManifestSHA256) && e.ReviewerID != "" && e.SelectionID != "" && e.ReleaseID != "" &&
		e.KeyEpoch > 0 && e.PolicyEpoch > 0
}
