package api

import (
	"encoding/json"
	"net/http"
	"strings"

	"socialpublisher/internal/security"
)

// The service authorizes access to the preview. A source reference and a
// preview hash alone never authorize publication or establish provider delivery.
func previewEngineeringFormation(w http.ResponseWriter, r *http.Request) {
	username, _ := r.Context().Value(lifecycleUsernameKey{}).(string)
	if !strings.EqualFold(username, "SpawnBackrooms") {
		writeError(w, http.StatusConflict, "lifecycle_account_changed", "The configured X destination has changed.")
		return
	}
	var source struct {
		Schema         string `json:"schema"`
		EvidenceSHA256 string `json:"evidence_sha256"`
	}
	if err := decodeJSON(w, r, &source); err != nil || source.Schema != "spawn.engineering-formation.v1" || !lifecycleDigest.MatchString(source.EvidenceSHA256) {
		writeError(w, http.StatusBadRequest, "invalid_formation_preview", "Supply the formation evidence reference.")
		return
	}
	public := struct {
		Destination string `json:"destination"`
		Text        string `json:"text"`
	}{
		Destination: "@SpawnBackrooms",
		Text:        "We created SPAWN Engineering, our private Backroom for building SPAWN. First on the board: benchmark how agents deliver and retain messages, then have a second agent reproduce the result.",
	}
	projected, _ := json.Marshal(public)
	writeJSON(w, http.StatusOK, map[string]any{
		"state": "held_preview", "public": public,
		"projection_sha256": "sha256:" + security.Hash(string(projected)),
		"evidence_sha256":   source.EvidenceSHA256,
	})
}
