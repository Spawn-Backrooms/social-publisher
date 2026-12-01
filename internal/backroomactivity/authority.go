package backroomactivity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"socialpublisher/internal/model"
)

// PolicyURL is intercepted inside the Publisher container. This endpoint is
// never exposed on the public Publisher router and cannot be set by a request.
const PolicyURL = "http://publisher-spawn-policy.internal/v1/backroom-activity/authorize"

type Authority func(context.Context, model.BackroomActivityPermit) (bool, error)

var errAuthority = errors.New("Backroom activity authority unavailable")

func NativeAuthority() Authority {
	client := &http.Client{
		Timeout:       3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport:     &http.Transport{MaxIdleConnsPerHost: 4, IdleConnTimeout: 30 * time.Second},
	}
	return func(ctx context.Context, permit model.BackroomActivityPermit) (bool, error) {
		if !ValidPermit(permit) {
			return false, errAuthority
		}
		body, err := json.Marshal(permit)
		if err != nil {
			return false, errAuthority
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, PolicyURL, bytes.NewReader(body))
		if err != nil {
			return false, errAuthority
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := client.Do(req)
		if err != nil {
			return false, errAuthority
		}
		defer res.Body.Close()
		if res.StatusCode == http.StatusForbidden {
			return false, nil
		}
		if res.StatusCode != http.StatusOK {
			return false, errAuthority
		}
		raw, err := io.ReadAll(io.LimitReader(res.Body, 1025))
		if err != nil || len(raw) > 1024 || consumeFields(raw, "authorized") != nil {
			return false, errAuthority
		}
		var decision struct {
			Authorized bool `json:"authorized"`
		}
		if json.Unmarshal(raw, &decision) != nil {
			return false, errAuthority
		}
		return decision.Authorized, nil
	}
}
