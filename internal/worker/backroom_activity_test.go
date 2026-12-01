package worker

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"socialpublisher/internal/backroomactivity"
	"socialpublisher/internal/model"
	"socialpublisher/internal/provider"
	"socialpublisher/internal/provider/x"
)

type activityTransport func(*http.Request) (*http.Response, error)

func (fn activityTransport) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }

type deadlineResponseBody struct{ context.Context }

func (r deadlineResponseBody) Read([]byte) (int, error) {
	<-r.Done()
	return 0, r.Err()
}

func TestBackroomActivityPolicyAtActualXRequest(t *testing.T) {
	for _, state := range []string{"permitted", "held", "unavailable", "uncertain", "definitive-reject", "deadline", "deadline-rejection", "renamed"} {
		t.Run(state, func(t *testing.T) {
			engine, storage, _ := setupEngine(t)
			storage.account.Identity.ID = "42"
			storage.account.Identity.Username = "SpawnBackrooms"
			raw, _ := json.Marshal(model.Token{AccessToken: "fixture", ExpiresAt: engine.now().Add(time.Hour), ProviderUserID: "42"})
			storage.account.EncryptedToken, _ = engine.Tokens.Vault.Seal(raw, storage.account.TokenAAD())
			permit := model.BackroomActivityPermit{EventID: backroomactivity.Digest("original"), AccountRef: storage.account.ID,
				PolicySHA256: backroomactivity.Digest("policy"), AdmissionSHA256: backroomactivity.Digest("admission")}
			deadline := time.Now().Add(time.Hour)
			if state == "deadline" || state == "deadline-rejection" {
				deadline = time.Now().Add(500 * time.Millisecond)
			}
			storage.target.BackroomActivity = &model.BackroomActivityTarget{Permit: permit}
			storage.target.Content = model.Content{Text: "Delta Star: Started the retained check.", PublishBefore: &deadline}
			engine.BackroomActivityProviderID = "42"
			checks, sends := 0, 0
			engine.BackroomActivityAuthority = func(ctx context.Context, got model.BackroomActivityPermit) (bool, error) {
				checks++
				if got != permit || sends != 0 || len(storage.checkpoints) != 0 {
					t.Fatal("authority checked after the boundary")
				}
				if state == "deadline" {
					select {
					case <-ctx.Done():
						return false, ctx.Err()
					case <-time.After(2 * time.Second):
						t.Fatal("publication deadline did not apply to policy check")
					}
				}
				if state == "unavailable" {
					return false, errors.New("fixture authority unavailable")
				}
				return state != "held", nil
			}
			adapter := x.New(provider.Config{HTTPClient: &http.Client{Transport: activityTransport(func(req *http.Request) (*http.Response, error) {
				var body string
				status := 200
				switch req.Method {
				case http.MethodGet:
					body = `{"data":{"id":"42","username":"SpawnBackrooms","name":"Fixture"}}`
					if state == "renamed" {
						body = `{"data":{"id":"42","username":"OtherHandle","name":"Fixture"}}`
					}
				case http.MethodPost:
					if req.URL.Path != "/2/tweets" || checks != 1 || len(storage.checkpoints) != 1 ||
						!storage.checkpoints[0].Unsafe || storage.checkpoints[0].Stage != "x.create" {
						t.Fatal("provider mutation preceded verified and journaled authority")
					}
					sends++
					if state == "uncertain" {
						return nil, errors.New("lost provider response")
					}
					body = `{"data":{"id":"321"}}`
					if state == "deadline-rejection" {
						return &http.Response{StatusCode: 429, Header: make(http.Header),
							Body: io.NopCloser(deadlineResponseBody{req.Context()}), Request: req}, nil
					}
					if state == "definitive-reject" {
						status = 429
						body = `{}`
					}
				default:
					t.Fatalf("unexpected HTTP request: %s", req.Method)
				}
				return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body)), Request: req}, nil
			})}})
			engine.Adapters[model.X] = adapter
			if err := engine.RunOnce(context.Background()); err != nil {
				t.Fatal(err)
			}
			if state == "renamed" {
				if sends != 0 || checks != 0 || storage.finished == nil || storage.finished.Error != "backroom_activity_destination_changed" {
					t.Fatalf("renamed X account was not held: %+v", storage.finished)
				}
				return
			}
			if storage.finished == nil || checks != 1 {
				t.Fatalf("authority or receipt missing: %+v", storage.finished)
			}
			switch state {
			case "permitted":
				if sends != 1 || storage.finished.Status != "published" || storage.finished.RemoteID != "321" ||
					storage.finished.Progress.Stage != "x.published" || len(storage.checkpoints) != 1 {
					t.Fatalf("publication receipt missing: %+v", storage.finished)
				}
			case "definitive-reject", "deadline-rejection":
				if sends != 1 || storage.finished.Status != "retrying" || knownProgress(storage.finished.Progress) || storage.finished.Progress.Unsafe ||
					len(storage.checkpoints) != 2 || storage.checkpoints[1].Unsafe || knownProgress(storage.checkpoints[1]) {
					t.Fatalf("definitive X rejection did not return to safe cancellable state: %+v", storage.finished)
				}
				if state == "deadline-rejection" {
					return
				}
				storage.target.Progress = storage.finished.Progress
				storage.claim = false
				engine.BackroomActivityAuthority = func(context.Context, model.BackroomActivityPermit) (bool, error) { return false, nil }
				if err := engine.RunOnce(context.Background()); err != nil || sends != 1 || storage.finished.Status != "retrying" {
					t.Fatalf("withdrawn original was sent: %v", err)
				}
			case "uncertain":
				if sends != 1 || storage.finished.Status != "needs_attention" {
					t.Fatalf("lost response left unsafe publish eligible: %+v", storage.finished)
				}
				storage.target.Progress = storage.finished.Progress
				storage.claim = false
				if err := engine.RunOnce(context.Background()); err != nil || sends != 1 || checks != 1 {
					t.Fatalf("uncertain original was retried: %v", err)
				}
			default:
				if sends != 0 || storage.finished.Status != "retrying" || len(storage.checkpoints) != 0 {
					t.Fatalf("denial advanced the original: %+v", storage.finished)
				}
			}
		})
	}
}
