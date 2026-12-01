package backroomactivity

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestCurrentReleaseRequiresAffirmativeAuthority(t *testing.T) {
	now := time.Now()
	clock := func() time.Time { return now }
	deadline := now.Add(time.Minute)
	for _, c := range []struct {
		name string
		check func(context.Context) (bool, error)
		want error
	}{
		{"absent", nil, ErrReleaseUnavailable},
		{"held", func(context.Context) (bool, error) { return false, nil }, ErrReleaseHeld},
		{"unavailable", func(context.Context) (bool, error) { return true, errors.New("lost response") }, ErrReleaseUnavailable},
		{"approved", func(ctx context.Context) (bool, error) {
			if got, ok := ctx.Deadline(); !ok || !got.Equal(deadline) { t.Fatal("wrong deadline", got) }
			return true, nil
		}, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := RequireCurrentRelease(context.Background(), deadline, clock, c.check); got != c.want { t.Fatalf("got %v want %v", got, c.want) }
		})
	}
}

func TestCurrentReleaseExpiresBeforeAndDuringAuthority(t *testing.T) {
	now := time.Now()
	clock := func() time.Time { return now }
	deadline := now.Add(time.Minute)
	if got := RequireCurrentRelease(context.Background(), now, clock, func(context.Context) (bool, error) { t.Fatal("expired call reached authority"); return true, nil }); got != ErrReleaseExpired { t.Fatal(got) }
	if got := RequireCurrentRelease(context.Background(), deadline, clock, func(context.Context) (bool, error) { now = deadline; return true, nil }); got != ErrReleaseExpired { t.Fatal(got) }
}

func TestCurrentReleaseCancellationAndWithdrawalAreNotCached(t *testing.T) {
	now := time.Now()
	clock := func() time.Time { return now }
	deadline := now.Add(time.Minute)
	ctx, cancel := context.WithCancel(context.Background())
	if got := RequireCurrentRelease(ctx, deadline, clock, func(context.Context) (bool, error) { cancel(); return true, nil }); got != ErrReleaseUnavailable { t.Fatal(got) }
	calls, allowed := 0, true
	check := func(context.Context) (bool, error) { calls++; return allowed, nil }
	if got := RequireCurrentRelease(context.Background(), deadline, clock, check); got != nil { t.Fatal(got) }
	allowed = false
	if got := RequireCurrentRelease(context.Background(), deadline, clock, check); got != ErrReleaseHeld || calls != 2 { t.Fatal(got, calls) }
}
