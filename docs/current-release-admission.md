# Current release at admission and dispatch

A new Backroom activity admission requires the current policy port to affirm the
exact permit (event, account, policy digest, SHA-256 of the original admission
wire) within its publication deadline. The API checks before provider capability
validation and again immediately before the queue write. Missing, withdrawn,
unavailable or expired authority leaves the draft held. Replaying the exact
committed receipt is not a new release; GET remains the recovery path when
intake/admission is paused. The worker separately rechecks the permit at the
external create boundary. The observation across services is not an atomic
revocation fence. The policy owner must qualify the remaining observation-to-effect
window and evaluate a retained producer admission intent before a post exists.

This candidate reuses the existing default-off Go sender and native policy port.
No operational account, credentials, new policy or deployment are supplied.

Run with the repository's pinned Go version:

```sh
go test ./internal/backroomactivity ./internal/api ./internal/worker
go test ./...
```

An isolated standard-library-only check of the new gate can also run with
`go test internal/backroomactivity/release.go internal/backroomactivity/release_test.go`.
It does not qualify the entire sender. Full mounted API, worker, SQLite and
installed-host composition remain separate.

## Local Go sender + real SQLite bridge

With the repository's pinned Go compiler/dependencies and Node >=24 already installed, run:

```sh
node --experimental-transform-types cloudflare/test/native-activity-bridge.mjs
```

This opt-in test uses the real public Go API, worker, X adapter, native RPC client, account/operation/job handlers and file-backed v2 SQLite, with a loopback-only test bridge and injected provider HTTP transport. It discards successful committed draft/post replies, reopens SQLite, re-reads exact originals, denies missing/current-withdrawn permission, cancels one queued original and quarantines one ambiguous provider create. No external sends or credentials. The script requires cached Go dependencies and refuses toolchain/network downloads. It does not emulate the actual Cloudflare controller or installed host. An optional synthetic `SPAWN_LOCAL_SOURCE_SHA256` binds the reviewed output digest from a separately qualified Creator run; the bridge does not itself execute a Creator workflow or verify that review. Full integrated execution and independent review are required before acceptance.
