import {NativeError, validOwner, type NativeDatabase, type NativeHandlers, type Target, type Wire} from './database.ts';

const PREFIX = 'lifecycle-v1:';
// Historical isolated selections always carry an exact future expiry.
export const BACKROOM_ACTIVITY_QUEUE_FENCE = 0;
const PREFIXED_DIGEST = /^sha256:[a-f0-9]{64}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,128}$/;
const PROVIDER = /^[0-9]{1,30}$/;
const KINDS = new Set(['room_opened', 'work_started', 'work_advanced', 'evidence_ready',
  'review_started', 'revision_started', 'result_verified', 'result_open', 'work_closed',
  'upstream_submitted', 'upstream_decided', 'correction']);
export const BACKROOM_ACTIVITY_DRAFTS_FLAG = 'LIFECYCLE_BACKROOM_ACTIVITY_DRAFTS_ENABLED';
export const BACKROOM_ACTIVITY_PUBLISH_FLAG = 'LIFECYCLE_BACKROOM_ACTIVITY_PUBLISH_ENABLED';

function need(ok: unknown, code = 'conflict'): asserts ok { if (!ok) throw new NativeError(code); }
function hasKeys(value: unknown, names: string[]): value is Wire {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}
const digest = (value: unknown): value is string => typeof value === 'string' && PREFIXED_DIGEST.test(value);
const draftKey = (event: string) => PREFIX + event;
const workPrefix = (account: string, work: string) => PREFIX + account + ':' + work + ':';
const postKey = (event: string) => 'lifecycle.' + event.slice(7);

function ready(db: NativeDatabase) {
  need(db.one('SELECT 1 FROM ns_schema WHERE version=2'), 'admission_unavailable');
}

function draftAccount(db: NativeDatabase, owner: Wire, account: string) {
  const a = db.ownedAccount(owner, account);
  need(a.platform === 'x' && PROVIDER.test(a.identity?.id ?? '') && String(a.identity?.username).toLowerCase() === 'spawnbackrooms');
  return a;
}

function validateDraft(owner: Wire, draft: unknown) {
  need(validOwner(owner) && hasKeys(draft, ['state', 'input', 'text', 'text_sha256']) && draft.state === 'held_draft' && digest(draft.text_sha256));
  const input = draft.input;
  need(hasKeys(input, ['schema', 'event_id', 'work_ref', 'source_sha256', 'account_ref', 'kind', 'room', 'summary', 'detail', 'url']) &&
    input.schema === 'spawn.backroom-activity.v1' && KINDS.has(input.kind) &&
    [input.event_id, input.work_ref, input.source_sha256].every(digest) &&
    typeof input.account_ref === 'string' && ACCOUNT.test(input.account_ref));
  for (const [value, max, required] of [[input.room, 48, true], [input.summary, 110, true], [input.detail, 110, false]] as const) {
    need(typeof value === 'string' && (!required || value.length > 0) && value.trim() === value &&
      [...value].length <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u.test(value));
  }
  need(typeof input.url === 'string' && input.url.startsWith('https://spawnbackrooms.com/') &&
    input.url.length <= 8192 && !/[?#\x00-\x20\\]/u.test(input.url));
  need(draft.text === input.room + ': ' + input.summary + (input.detail ? '\n\n' + input.detail : '') + '\n\n' + input.url);
  return draft;
}

function retainedDraft(db: NativeDatabase, owner: Wire, stored: string) {
  const retained: unknown = JSON.parse(stored);
  need(hasKeys(retained, ['draft', 'provider_user_id']));
  const draft = validateDraft(owner, retained.draft);
  need(draftAccount(db, owner, draft.input.account_ref).identity.id === retained.provider_user_id);
  return draft;
}

export function getBackroomActivityDraft(db: NativeDatabase, owner: Wire, id: string) {
  ready(db);
  need(validOwner(owner) && digest(id));
  const row = db.one<{body: string}>(
    'SELECT body FROM ns_engineering_drafts WHERE owner_tenant=? AND owner_subject=? AND milestone_id=?',
    owner.tenant_id, owner.sub, draftKey(id));
  need(row, 'not_found');
  const draft = retainedDraft(db, owner, row.body);
  need(draft.input.event_id === id);
  return draft;
}

export const backroomActivityHandlers: NativeHandlers = {
  SaveBackroomActivityDraft(db, [owner, draft]) {
    ready(db);
    const {input} = validateDraft(owner, draft);
    const providerID = draftAccount(db, owner, input.account_ref).identity.id;
    const key = draftKey(input.event_id);
    const ref = workPrefix(input.account_ref, input.work_ref) + input.event_id;
    const prior = db.one<{body: string}>(
      'SELECT body FROM ns_engineering_drafts WHERE owner_tenant=? AND owner_subject=? AND milestone_id=?',
      owner.tenant_id, owner.sub, key);
    if (prior) {
      const saved = retainedDraft(db, owner, prior.body);
      need(JSON.stringify(draft) === JSON.stringify(saved), 'idempotency');
      return saved;
    }
    // Neither legacy digest column admits this prefix through its original
    // handlers. The exact v2 SQLite ledger and old held draft bytes stay intact.
    db.rows('INSERT INTO ns_engineering_drafts(owner_tenant,owner_subject,milestone_id,milestone_ref,body) VALUES(?,?,?,?,?)',
      owner.tenant_id, owner.sub, key, ref, JSON.stringify({draft, provider_user_id: providerID}));
    return draft;
  },
  GetBackroomActivityDraft(db, [owner, id]) {
    return getBackroomActivityDraft(db, owner, id);
  },
  GetBackroomActivityPost(db, [owner, id]) {
    const draft = getBackroomActivityDraft(db, owner, id);
    const row = db.one<{id: string}>('SELECT id FROM ns_posts WHERE owner_tenant=? AND owner_subject=? AND idem_key=?',
      owner.tenant_id, owner.sub, postKey(id));
    need(row, 'not_found');
    const post = db.ownedPost(owner, row.id);
    need(post.targets.length === 1 && post.targets[0].backroom_activity?.permit?.event_id === id &&
      post.targets[0].account_id === draft.input.account_ref);
    return post;
  },
};

export function bindBackroomActivityTarget(db: NativeDatabase, owner: Wire, target: Target, key: string, requestHash: string) {
  const activity = target.backroom_activity;
  need(hasKeys(activity, ['permit', 'work_ref', 'parent_event_id']));
  const {permit, parent_event_id: parent, work_ref: work} = activity;
  need(hasKeys(permit, ['event_id', 'account_ref', 'policy_sha256', 'admission_sha256']) && digest(permit.event_id) &&
    digest(work) && digest(permit.policy_sha256) && permit.admission_sha256 === 'sha256:' + requestHash &&
    key === postKey(permit.event_id) && target.account_id === permit.account_ref &&
    (parent === null || digest(parent) && parent !== permit.event_id));
  const draft = getBackroomActivityDraft(db, owner, permit.event_id);
  const account = draftAccount(db, owner, permit.account_ref);
  const deadline = db.millis(target.content.publish_before);
  need(draft.input.work_ref === work && draft.input.account_ref === permit.account_ref && target.content.text === draft.text &&
    target.platform === 'x' && account.status === 'active' && target.content.media == null && target.content.options == null &&
    deadline !== null && deadline > db.now && deadline <= db.now + 86_400_000);
  need((draft.input.kind !== 'correction' || parent !== null) && (draft.input.kind !== 'room_opened' || parent === null));
  if (parent === null) {
    need(target.content.reply == null);
  } else {
    const reply = target.content.reply;
    const parentPost = backroomActivityHandlers.GetBackroomActivityPost(db, [owner, parent]) as Wire;
    const original = parentPost.targets[0];
    need(original.backroom_activity.work_ref === work && original.account_id === target.account_id && original.platform === 'x' &&
      original.status === 'published' && !original.progress?.unsafe && original.progress?.stage === 'x.published' &&
      typeof original.remote_id === 'string' && reply?.post_id === parentPost.id &&
      reply.remote_id === original.remote_id && reply.owner_id === account.identity.id &&
      (draft.input.kind === 'correction' || original.content.reply == null), 'conflict');
  }

  // Serialize each work thread against queued or ambiguous originals. The
  // indexed work prefix avoids scanning historical deliveries for other work.
  if (draft.input.kind !== 'room_opened') {
    const prefix = workPrefix(permit.account_ref, work);
    const blocker = db.one(`SELECT 1 FROM ns_engineering_drafts d
      JOIN ns_posts p ON p.owner_tenant=d.owner_tenant AND p.owner_subject=d.owner_subject
        AND p.idem_key='lifecycle.'||substr(d.milestone_id,?)
      JOIN ns_targets t ON t.post_id=p.id
      WHERE d.owner_tenant=? AND d.owner_subject=? AND d.milestone_ref>=? AND d.milestone_ref<?
        AND json_extract(d.body,'$.draft.input.kind')<>'room_opened' AND json_type(t.body,'$.backroom_activity')='object'
        AND (t.status IN ('queued','retrying','processing','running','needs_attention')
          OR (?=1 AND json_extract(t.body,'$.backroom_activity.parent_event_id') IS NULL)) LIMIT 1`,
      PREFIX.length + 8, owner.tenant_id, owner.sub, prefix, prefix + '~', parent === null ? 1 : 0);
    need(!blocker, 'conflict');
  }

  // These targets stay dormant under an unmodified v2 dispatcher. The
  // separate existing single-event operator scope never dispatches them.
  target.single_event_window = BACKROOM_ACTIVITY_QUEUE_FENCE;
}
