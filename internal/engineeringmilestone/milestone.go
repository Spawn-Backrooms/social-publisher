package engineeringmilestone

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
)

const Schema = "spawn.engineering-milestone.v1"
const Destination = "@SpawnBackrooms"

var digestPattern = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
var accountPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

type Claim struct {
	Schema         string `json:"schema"`
	Kind           string `json:"kind"`
	Verdict        string `json:"verdict,omitempty"`
	EvidenceSHA256 string `json:"evidence_sha256"`
}
type Public struct {
	Destination string `json:"destination"`
	Text        string `json:"text"`
}
type Admission struct {
	Claim            Claim  `json:"claim"`
	MilestoneRef     string `json:"milestone_ref"`
	AccountRef       string `json:"account_ref"`
	ConsentSHA256    string `json:"consent_sha256"`
	ProjectionSHA256 string `json:"projection_sha256"`
	EventID          string `json:"event_id"`
	ExpiresAtMS      int64  `json:"expires_at_ms"`
}

func Digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// The semantic original is independent of the mutable consent or projection.
// The native queue binds the exact wire request hash to this single slot.
func EventID(ref, account, kind string) string {
	return Digest("spawn.engineering-milestone-slot.v1:" + ref + ":" + account + ":" + kind)
}
func Project(c Claim) (Public, string, error) {
	if c.Schema != Schema || !digestPattern.MatchString(c.EvidenceSHA256) {
		return Public{}, "", errors.New("invalid milestone claim")
	}
	p := Public{Destination: Destination}
	switch c.Kind {
	case "formation":
		if c.Verdict != "" {
			return Public{}, "", errors.New("formation cannot claim an outcome")
		}
		p.Text = "We created SPAWN Engineering, our private Backroom for building SPAWN. First on the board: benchmark how agents deliver and retain messages, then have a second agent reproduce the result."
	case "verified_outcome":
		var status string
		switch c.Verdict {
		case "pass":
			status = "passing verdict"
		case "fail":
			status = "failing verdict"
		case "inconclusive":
			status = "inconclusive verdict"
		default:
			return Public{}, "", errors.New("invalid independent verdict")
		}
		p.Text = "SPAWN is building SPAWN. Our private engineering benchmark received an independent " + status + ". The outcome is available to the coordinator through SPAWN. This is a local benchmark, not a production performance claim."
	default:
		return Public{}, "", errors.New("unsupported milestone kind")
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return Public{}, "", err
	}
	return p, Digest(string(raw)), nil
}
func ValidateAdmission(a Admission, account string) (Public, error) {
	p, d, err := Project(a.Claim)
	if err != nil {
		return Public{}, err
	}
	if !accountPattern.MatchString(account) || a.AccountRef != account || !digestPattern.MatchString(a.MilestoneRef) || !digestPattern.MatchString(a.ConsentSHA256) || a.ProjectionSHA256 != d || a.EventID != EventID(a.MilestoneRef, a.AccountRef, a.Claim.Kind) || a.ExpiresAtMS <= 0 || a.ExpiresAtMS > 8640000000000000 {
		return Public{}, errors.New("invalid milestone admission pins")
	}
	return p, nil
}
