import {getBackroomActivityDraft} from './backroom-activity.ts';
import {NativeError, sameOwner, sha256, type NativeDatabase, type NativeEnvelope, type NativeHandlers, type NativeResponse, type Wire} from './database.ts';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isID = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const PREFIX = 'activity-origin-v1:';
const VERSION = 'spawn.publisher.held-origin.v1';
const VERIFIER = 'spawn.knowledge-release.offline-verifier.v1';
const PROFILE = 'spawn.knowledge-release.ed25519-ml-dsa-65.v1';

// Only the receiver supplies these ports. A review reference selects an immutable,
// authenticated local decision. The host resolves the recipient policy separately
// from the signed release and controls access to its opening.
export interface ActivityEvidencePorts {
  resolveReview(owner: Wire, eventId: string, reviewSHA256: string): Promise<{
    reviewJSON: string; receipt: Wire; policy: Wire; opening: unknown; fence: string;
  } | null>;
  // Synchronous local authority check in the committing SQLite transaction.
  isCurrent(db: NativeDatabase, owner: Wire, eventId: string, reviewSHA256: string, fence: string): boolean;
  verifyOrigin(receipt: unknown, policy: unknown, now: number): Promise<Wire>;
  verifyReleasedObjectBytes(release: unknown, selectionId: string, opening: unknown, bytes: Uint8Array, now: string): Promise<{sha256: string; mediaType: string}>;
}

function requireMatch(value: unknown): asserts value {
  if (!value) throw new NativeError('conflict', 'activity_evidence_mismatch');
}

function checkBinding(evidence: Wire, draft: Wire) {
  requireMatch(evidence && evidence.schema === VERSION && evidence.event_id === draft.input.event_id &&
    evidence.account_ref === draft.input.account_ref && evidence.source_sha256 === draft.input.source_sha256 &&
    evidence.text_sha256 === draft.text_sha256 && DIGEST.test(evidence.review_sha256) && DIGEST.test(evidence.manifest_sha256) &&
    isID(evidence.selection_id) && isID(evidence.reviewer_id) && isID(evidence.release_id) &&
    Number.isSafeInteger(evidence.key_epoch) && evidence.key_epoch > 0 &&
    Number.isSafeInteger(evidence.policy_epoch) && evidence.policy_epoch > 0);
}

function retained(db: NativeDatabase, owner: Wire, draft: Wire): Wire | null {
  const row = db.one<{body: string}>('SELECT body FROM ns_engineering_drafts WHERE owner_tenant=? AND owner_subject=? AND milestone_id=?',
    owner.tenant_id, owner.sub, PREFIX + draft.input.event_id);
  if (!row) return null;
  const evidence = JSON.parse(row.body);
  checkBinding(evidence, draft);
  return evidence;
}

export const activityEvidenceReads: NativeHandlers = {
  GetBackroomActivityEvidence(db, [owner, id]) {
    const evidence = retained(db, owner, getBackroomActivityDraft(db, owner, id));
    if (!evidence) throw new NativeError('not_found');
    return evidence;
  },
};

async function verify(ports: ActivityEvidencePorts, owner: Wire, draft: Wire, ref: string, now: number) {
  const record = await ports.resolveReview(owner, draft.input.event_id, ref);
  requireMatch(record);
  const {reviewJSON, receipt, policy, opening, fence} = structuredClone(record);
  const canonical = receipt.canonicalRelease;
  requireMatch(typeof canonical === 'string' && typeof fence === 'string' && fence.length > 0);
  requireMatch(typeof reviewJSON === 'string' && 'sha256:' + (await sha256(reviewJSON)) === ref);
  const review = JSON.parse(reviewJSON);
  requireMatch(review.schema === 'spawn.publisher.activity-review.v1' && review.decision === 'accepted' &&
    sameOwner(owner, review.owner) && review.account_ref === draft.input.account_ref &&
    review.source_sha256 === draft.input.source_sha256 && review.event_id === draft.input.event_id &&
    review.text_sha256 === draft.text_sha256 && isID(review.reviewer_id) && isID(review.selection_id));
  requireMatch(policy?.expected?.purpose === 'review' && policy.expected.recipient?.ownerId === owner.sub &&
    policy.expected.recipient?.projectId === owner.tenant_id);
  const manifest = JSON.parse(canonical);
  requireMatch('sha256:' + (await sha256(canonical)) === review.manifest_sha256);
  const result = await ports.verifyOrigin(receipt, policy, now);
  requireMatch(result.ok === true && result.verifier === VERIFIER && result.profile === PROFILE &&
    'sha256:' + result.manifestSha256 === review.manifest_sha256);
  requireMatch(manifest.selection.some((item: Wire) => item.selectionId === review.selection_id && item.kind === 'asset'));
  let opened;
  try {
    opened = await ports.verifyReleasedObjectBytes(manifest, review.selection_id,
      opening, new TextEncoder().encode(draft.text), String(now));
  } catch {
    throw new NativeError('conflict', 'activity_evidence_mismatch');
  }
  requireMatch(opened.mediaType === 'text/plain' && 'sha256:' + opened.sha256 === draft.text_sha256);
  const evidence = {schema: VERSION, event_id: review.event_id, account_ref: review.account_ref, source_sha256: review.source_sha256,
    text_sha256: review.text_sha256, review_sha256: ref, reviewer_id: review.reviewer_id, selection_id: review.selection_id,
    release_id: result.releaseId, manifest_sha256: review.manifest_sha256, key_epoch: result.keyEpoch, policy_epoch: result.policyEpoch};
  checkBinding(evidence, draft);
  return {evidence, fence, issuedAt: BigInt(manifest.issuedAt), expiresAt: BigInt(manifest.expiresAt)};
}

// Run the native session, fence, account and immutable draft checks before the
// asynchronous verifier, then repeat them in the transaction that commits the
// attachment. Replaying a historical attachment needs no private opening.
export async function attachBackroomActivityEvidence(db: NativeDatabase, input: NativeEnvelope, ports?: ActivityEvidencePorts): Promise<NativeResponse> {
  if (input?.op !== 'AttachBackroomActivityEvidence') return {ok: false, error: 'conflict'};
  const envelope = structuredClone(input);
  let subject: {owner: Wire; draft: Wire; ref: string; now: number} | undefined;
  let verified: Awaited<ReturnType<typeof verify>> | undefined;
  const handlers: NativeHandlers = {AttachBackroomActivityEvidence(db, args) {
    const [owner, id, ref] = args;
    requireMatch(args.length === 3 && typeof ref === 'string' && DIGEST.test(ref));
    const draft = getBackroomActivityDraft(db, owner, id);
    const prior = retained(db, owner, draft);
    if (prior) {
      if (prior.review_sha256 !== ref) throw new NativeError('idempotency');
      return prior;
    }
    if (!verified) {
      subject = {owner, draft, ref, now: db.now};
      throw new NativeError('admission_unavailable', 'activity_evidence_pending');
    }
    const {evidence, fence, issuedAt, expiresAt} = verified;
    checkBinding(evidence, draft);
    requireMatch(subject && draft.text === subject.draft.text);
    requireMatch(BigInt(db.now) >= issuedAt && BigInt(db.now) < expiresAt && ports?.isCurrent(db, owner, id, ref, fence) === true);
    db.rows('INSERT INTO ns_engineering_drafts(owner_tenant,owner_subject,milestone_id,milestone_ref,body) VALUES(?,?,?,?,?)',
      owner.tenant_id, owner.sub, PREFIX + id, PREFIX + id, JSON.stringify(evidence));
    return evidence;
  }};
  const initial = await db.process(envelope, handlers);
  if (!subject || initial.ok || initial.reason !== 'activity_evidence_pending' || !ports) return initial;
  try {
    verified = await verify(ports, subject.owner, subject.draft, subject.ref, subject.now);
  } catch (error) {
    if (error instanceof NativeError || error instanceof SyntaxError) return {ok: false, error: 'conflict'};
    return {ok: false, error: 'admission_unavailable'};
  }
  return db.process(envelope, handlers);
}
