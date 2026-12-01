# Native held-draft / queue reference candidate

The existing public Go sender is retained. This additive source slice opens the actual native SQLite ledger, v2 held-draft handlers, queue jobs, and closed engineering projection package. The broader Backroom activity handlers and corresponding database/job implementation are copied **as an unmerged candidate**, from source revision `a69347dcb12d49a70c556e3445266810ba28e6be`; the v2 engineering-draft/projection code was already merged. This is not a deployed controller or a new release. The continuation ports the existing Go sender's activity admission, worker dispatch fence and native DTOs from the same candidate, plus the separately reviewed current-release gate. It does not add a deployment configuration.

- Held draft intake saves exactly one selected event; no provider call or post/target creation occurs.
- The actual queue binding checks the retained draft, owner, exact text, account, admission digest, thread and deadline. Ordinary dispatch excludes activity-fenced targets.
- Cancellation and unsafe lease recovery use the existing queue state machine.
- The private producer must establish current release permission and the existing worker must recheck it immediately before external mutation. The storage predicate alone is not that authority. This draft includes the candidate Go dispatch path, but does not export or mount the private policy service binding. Do not expose the reference RPC to untrusted callers.

## Local commands

Node 24+ (TypeScript parameter properties require transform-types):

```sh
node --experimental-transform-types --test cloudflare/test/held-draft-local.test.mjs
go test ./internal/engineeringmilestone
go test ./...
```

The new test uses the actual native modules with real file-backed SQLite and fixture identities, local clock and simulated trusted queue caller. It exercises additive migration, restart, lost reply, mismatched admission, cancellation and unsafe-outcome quarantine. It makes no external sends or genuine permission claims. The actual Go sender source is included with provider-transport fixtures; full locked Go tests, mounted worker, real host approval and combined Creator-to-Publisher scenario require subsequent qualification.

The production container controller, runtime/session recovery specializations and environment bindings remain excluded pending an explicit sanitized closure review. No incident-specific identifiers, account credentials, actual state or secrets are exported.

See [current release admission](current-release-admission.md) for the exact permit checks before queue admission and worker dispatch. Source candidate, not activated service.
