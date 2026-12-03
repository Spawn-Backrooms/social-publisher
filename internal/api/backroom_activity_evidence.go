package api

import (
	"net/http"

	"socialpublisher/internal/backroomactivity"
	"socialpublisher/internal/store"
)

func (s *Server) backroomActivityEvidence(w http.ResponseWriter, r *http.Request) {
	attach := r.Method == http.MethodPost
	if attach && !s.Lifecycle.BackroomActivityDraftsEnabled {
		writeError(w, 503, "backroom_activity_drafts_disabled", "Backroom activity draft intake is paused.")
		return
	}
	db, ok := s.backroomActivityStore(w, r)
	if !ok {
		return
	}
	evidenceDB, ok := db.(store.BackroomActivityEvidenceStore)
	if !ok {
		writeError(w, 503, "backroom_activity_evidence_unavailable", "The activity evidence store is unavailable.")
		return
	}
	id := r.PathValue("event_id")
	if !backroomactivity.ValidDigest(id) {
		writeError(w, 400, "invalid_backroom_activity_draft", "Use the original event ID.")
		return
	}
	draft, err := s.loadBackroomActivityDraft(r.Context(), db, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	var evidence backroomactivity.HeldEvidence
	var in backroomactivity.EvidenceRequest
	if attach {
		if err := decodeJSON(w, r, &in); err != nil || !backroomactivity.ValidDigest(in.ReviewSHA256) {
			writeError(w, 400, "invalid_activity_review", "Supply the immutable receiver review reference.")
			return
		}
		evidence, err = evidenceDB.AttachBackroomActivityEvidence(r.Context(), s.Lifecycle.Owner, id, in.ReviewSHA256)
	} else {
		evidence, err = evidenceDB.GetBackroomActivityEvidence(r.Context(), s.Lifecycle.Owner, id)
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	if !evidence.Matches(draft) || attach && evidence.ReviewSHA256 != in.ReviewSHA256 {
		writeError(w, 409, "backroom_activity_evidence_changed", "The retained evidence differs from the requested draft.")
		return
	}
	writeJSON(w, 200, evidence)
}
