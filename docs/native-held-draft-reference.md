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

## Signed origin and local review of a held revision

After the ordinary activity intake saves a draft, the lifecycle service can attach its receiver's review through `POST /v1/lifecycle/backroom-activity/drafts/{event_id}/evidence`. The JSON body has one field, `review_sha256`, with the `sha256:` prefix and the digest of the original review bytes. The receiver supplies its own policy and enrolled public keys. A matching `GET` recovers the retained attachment after restart, including when the source opening is offline. The Go API checks both the returned source and text digests against the existing held draft.

Mount `activityEvidenceReads` with the ordinary native handlers. Route the `AttachBackroomActivityEvidence` RPC to `attachBackroomActivityEvidence(db, envelope, ports)`. Both exports are in `cloudflare/src/native/activity-evidence.ts`. The serving installation provides the following ports.

| Port | Responsibility |
| --- | --- |
| `resolveReview` | Resolve the requested digest from the receiving owner's authenticated review store. Return its exact JSON, detached receipt, receiver-controlled policy, selected object opening and a local authorization fence. The review identifies the decision, reviewer, tenant and subject, account, event, source, text, manifest and selection. See the [test fixture](../cloudflare/test/activity-origin-fixture.mjs) for the complete record shape. The evidence owner retains the originals. |
| `verifyOrigin` | Call Core's `verifyOfflineKnowledgeRelease(rings, receipt, policy, now)` with the receiver's pinned codec. This path uses a dual-signed selection for purpose `review`. Its recipient owner and project match the Publisher subject and tenant. |
| `verifyReleasedObjectBytes` | Use the matching Rings SDK export. This profile selects a Rings asset that must open to the exact UTF-8 held text as `text/plain`. |
| `isCurrent` | Recheck the local authorization fence for this owner, event and review synchronously in the SQLite commit. An unavailable or withdrawn fence prevents first attachment. |

The attachment stores identifiers, digests and epochs. The native transaction rechecks the original held draft, current account, release validity period and receiver fence before its first write. Repeating the same attachment returns its original receipt. A new content revision needs a new matching review. A distinct namespaced row in the existing v2 ledger retains the attachment without changing historical draft bytes.

Evidence attachment records provenance. Fresh queue admission and provider dispatch continue to require their own current release permit. Policies that require reviewed origin for publication belong to that operator-owned permit decision. Attaching a review makes zero queue writes and does not change permissions for legacy workflows.

### Reproduce the cross-repository run

Use Go 1.26 and Node 24 with Publisher's locked Go dependencies cached. Check out public Core at `22c1328607447309fbf31e0e1d5ea8b5ee433eec` and Rings at `510b94312dbb6c04e0c948decfc896c9269aa4c9`. Run `npm ci --ignore-scripts && npm run build` in the Rings `backrooms` directory. From this repository run

```sh
SPAWN_RELEASE_CORE_ROOT=/path/to/spawn \
SPAWN_RELEASE_RINGS_ROOT=/path/to/backroom-rings/backrooms \
node --experimental-transform-types cloudflare/test/native-activity-bridge.mjs
```

The local receiver generates Ed25519 and ML-DSA-65 keys and signs selected assets for two text revisions. Requests run through the service-authenticated Go API, native RPC, file-backed SQLite and the Go sender. Cases cover an invalid signature, wrong opening, different signed text, rejected review, withdrawal before commit, lost attachment reply, a newly reviewed revision, independent dispatch authorization and an uncertain provider create. The provider uses an injected X transport and the review store uses synthetic local records. The installed Cloudflare controller and its production review and authority ports require separate qualification.
