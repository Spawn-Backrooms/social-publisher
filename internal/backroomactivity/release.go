package backroomactivity

import (
	"context"
	"errors"
	"time"
)

var (
	ErrReleaseHeld        = errors.New("backroom activity release held")
	ErrReleaseUnavailable = errors.New("backroom activity release authority unavailable")
	ErrReleaseExpired     = errors.New("backroom activity release window expired")
)

// RequireCurrentRelease checks the current authority at one effect boundary.
// The caller binds authorize to the exact validated original permit and current
// server-owned account and policy. A grant digest is not an authorization.
// The sender must check again at dispatch; an observation across services is
// not an atomic revocation fence. No retry or mutation is performed here.
func RequireCurrentRelease(ctx context.Context, deadline time.Time, now func() time.Time, authorize func(context.Context) (bool, error)) error {
	if now == nil || authorize == nil || ctx.Err() != nil {
		return ErrReleaseUnavailable
	}
	if !deadline.After(now()) {
		return ErrReleaseExpired
	}
	bounded, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	allowed, err := authorize(bounded)
	if !deadline.After(now()) {
		return ErrReleaseExpired
	}
	if err != nil || bounded.Err() != nil {
		return ErrReleaseUnavailable
	}
	if !allowed {
		return ErrReleaseHeld
	}
	return nil
}
