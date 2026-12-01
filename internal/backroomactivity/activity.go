// Package backroomactivity defines the privacy-filtered SPAWN activity wire.
// Only the trusted lifecycle producer may submit it.
package backroomactivity

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"socialpublisher/internal/model"
	"socialpublisher/internal/provider/x"
	"socialpublisher/internal/security"
)

const Schema = "spawn.backroom-activity.v1"

var digest = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
var account = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
var errEnvelope = errors.New("invalid Backroom activity envelope")

type DraftInput struct {
	Schema       string `json:"schema"`
	EventID      string `json:"event_id"`
	WorkRef      string `json:"work_ref"`
	SourceSHA256 string `json:"source_sha256"`
	AccountRef   string `json:"account_ref"`
	Kind         string `json:"kind"`
	Room         string `json:"room"`
	Summary      string `json:"summary"`
	Detail       string `json:"detail"`
	URL          string `json:"url"`
}

type HeldDraft struct {
	State      string     `json:"state"`
	Input      DraftInput `json:"input"`
	Text       string     `json:"text"`
	TextSHA256 string     `json:"text_sha256"`
}

type Admission struct {
	EventID       string  `json:"event_id"`
	AccountRef    string  `json:"account_ref"`
	TextSHA256    string  `json:"text_sha256"`
	PolicySHA256  string  `json:"policy_sha256"`
	ParentEventID *string `json:"parent_event_id"`
	ExpiresAtMS   int64   `json:"expires_at_ms"`
}

func Digest(text string) string     { return "sha256:" + security.Hash(text) }
func ValidDigest(value string) bool { return digest.MatchString(value) }

func (in DraftInput) EventKey() string {
	return Digest(strings.Join([]string{Schema, in.WorkRef, in.SourceSHA256, in.Kind, in.AccountRef}, "\n"))
}

func (in Admission) Permit(rawHash string) model.BackroomActivityPermit {
	return model.BackroomActivityPermit{EventID: in.EventID, AccountRef: in.AccountRef,
		PolicySHA256: in.PolicySHA256, AdmissionSHA256: "sha256:" + rawHash}
}

func ValidPermit(p model.BackroomActivityPermit) bool {
	return ValidDigest(p.EventID) && account.MatchString(p.AccountRef) &&
		ValidDigest(p.PolicySHA256) && ValidDigest(p.AdmissionSHA256)
}

func (in Admission) Valid(accountRef string) bool {
	return account.MatchString(in.AccountRef) && in.AccountRef == accountRef &&
		ValidDigest(in.EventID) && ValidDigest(in.TextSHA256) && ValidDigest(in.PolicySHA256) &&
		(in.ParentEventID == nil || ValidDigest(*in.ParentEventID) && *in.ParentEventID != in.EventID) &&
		in.ExpiresAtMS > 0 && in.ExpiresAtMS <= 8_640_000_000_000_000
}

func (in Admission) Deadline() time.Time { return time.UnixMilli(in.ExpiresAtMS).UTC() }

func NewHeldDraft(in DraftInput, accountRef string) (HeldDraft, error) {
	if in.Schema != Schema || !ValidDigest(in.WorkRef) || !ValidDigest(in.SourceSHA256) ||
		!account.MatchString(in.AccountRef) || in.AccountRef != accountRef || !validKind(in.Kind) ||
		in.EventID != in.EventKey() || !line(in.Room, 48, false) || !line(in.Summary, 110, false) ||
		!line(in.Detail, 110, true) || !evidenceURL(in.URL) {
		return HeldDraft{}, errEnvelope
	}
	text := in.Room + ": " + in.Summary
	if in.Detail != "" {
		text += "\n\n" + in.Detail
	}
	text += "\n\n" + in.URL
	if err := x.ValidateText(text); err != nil {
		return HeldDraft{}, errEnvelope
	}
	return HeldDraft{State: "held_draft", Input: in, Text: text, TextSHA256: Digest(text)}, nil
}

func validKind(kind string) bool {
	switch kind {
	case "room_opened", "work_started", "work_advanced", "evidence_ready", "review_started",
		"revision_started", "result_verified", "result_open", "work_closed", "upstream_submitted",
		"upstream_decided", "correction":
		return true
	}
	return false
}

func line(text string, limit int, optional bool) bool {
	if text == "" {
		return optional
	}
	if !utf8.ValidString(text) || strings.TrimSpace(text) != text || utf8.RuneCountInString(text) > limit {
		return false
	}
	for _, r := range text {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) || r == unicode.ReplacementChar ||
			r >= 0xFDD0 && r <= 0xFDEF || r&0xFFFF >= 0xFFFE {
			return false
		}
	}
	return true
}

func evidenceURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || !utf8.ValidString(raw) || !strings.HasPrefix(raw, "https://spawnbackrooms.com/") ||
		u.Scheme != "https" || u.Host != "spawnbackrooms.com" || u.User != nil ||
		u.Opaque != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.Contains(raw, "#") ||
		u.String() != raw || strings.Contains(u.Path, "\\") || strings.HasPrefix(u.Path, "//") {
		return false
	}
	return line(u.Path, 2048, false)
}

// consumeFields rejects missing, duplicate and case-folded property names. The
// two transport decoders must not disagree on which bytes authorized which fields.
func consumeFields(raw []byte, fields ...string) error {
	if !utf8.Valid(raw) {
		return errEnvelope
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return errEnvelope
	}
	seen := map[string]bool{}
	for decoder.More() {
		name, err := decoder.Token()
		if err != nil {
			return errEnvelope
		}
		key, ok := name.(string)
		if !ok || seen[key] {
			return errEnvelope
		}
		seen[key] = true
		var value json.RawMessage
		if decoder.Decode(&value) != nil || key != "parent_event_id" && bytes.Equal(value, []byte("null")) {
			return errEnvelope
		}
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim('}') || len(seen) != len(fields) {
		return errEnvelope
	}
	for _, field := range fields {
		if !seen[field] {
			return errEnvelope
		}
	}
	return nil
}

func (in *DraftInput) UnmarshalJSON(raw []byte) error {
	if err := consumeFields(raw, "schema", "event_id", "work_ref", "source_sha256", "account_ref", "kind", "room", "summary", "detail", "url"); err != nil {
		return err
	}
	type wire DraftInput
	return json.Unmarshal(raw, (*wire)(in))
}

func (in *Admission) UnmarshalJSON(raw []byte) error {
	if err := consumeFields(raw, "event_id", "account_ref", "text_sha256", "policy_sha256", "parent_event_id", "expires_at_ms"); err != nil {
		return err
	}
	type wire Admission
	return json.Unmarshal(raw, (*wire)(in))
}

func ConfirmedParent(draft HeldDraft, parent HeldDraft, post model.Post, destination model.Account) bool {
	if parent.Input.WorkRef != draft.Input.WorkRef || parent.Input.AccountRef != draft.Input.AccountRef ||
		len(post.Targets) != 1 || post.Targets[0].Content.Text != parent.Text ||
		(draft.Input.Kind != "correction" && post.Targets[0].Content.Reply != nil) {
		return false
	}
	_, err := model.ConfirmedXReply(post, destination)
	return err == nil
}
