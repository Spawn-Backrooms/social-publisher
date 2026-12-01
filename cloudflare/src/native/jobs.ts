import {NativeDatabase, NativeError, type NativeHandlers, type Post, type Target} from './database.ts';
import {BACKROOM_ACTIVITY_QUEUE_FENCE, bindBackroomActivityTarget} from './backroom-activity.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const PENDING = ['queued', 'retrying', 'processing'];
const FINISH_STATUSES = [...PENDING, 'published', 'failed', 'needs_attention', 'cancelled'];

function conflict(): never { throw new NativeError('conflict'); }
function string(value: unknown): value is string { return typeof value === 'string'; }
function owner(value: any) {
  if (!value || !string(value.tenant_id) || !value.tenant_id || !string(value.sub) || !value.sub) conflict();
  return value;
}
function integer(value: unknown, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) conflict();
  return value;
}
function duration(value: unknown, positive = false): number {
  const ns = integer(value, positive ? 1000 : 0);
  if (!positive && ns > DAY_MS * 1e6) conflict();
  // SQLite timestamps are milliseconds; round a positive lease up so that
  // sub-millisecond durations cannot create an already-expired lease.
  return positive ? Math.ceil(ns / 1e6) : ns / 1e6;
}
function known(progress: any): boolean { return Boolean(progress?.stage) || progress?.data != null; }
function progress(value: any) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || (value.stage !== undefined && !string(value.stage))
    || (value.unsafe !== undefined && typeof value.unsafe !== 'boolean')) conflict();
  return structuredClone(value);
}
function pristine(target: Target): boolean { return !target.progress?.unsafe && !known(target.progress); }
function clearLease(target: Target) { target.lease_token = ''; target.lease_until = null; delete target.claimed_at; }
function date(db: NativeDatabase, value: unknown): number {
  if (!string(value)) conflict();
  const ms = db.millis(value);
  if (ms === null) conflict();
  return ms;
}
function targetForPost(db: NativeDatabase, postID: string, targetID: string): Target {
  const target = db.target(targetID);
  if (target.post_id !== postID) throw new NativeError('not_found');
  return target;
}
function leased(db: NativeDatabase, id: string, token: string): Target {
  const row = db.one<{body: string}>('SELECT body FROM ns_targets WHERE id=? AND status=\'running\' AND lease_until>?', id, db.now);
  if (!row) throw new NativeError('lease_lost');
  const target = JSON.parse(row.body) as Target;
  if (!token || target.lease_token !== token) throw new NativeError('lease_lost');
  return target;
}
function lookup(db: NativeDatabase, principal: any, key: string, hash: string): Post {
  const o = owner(principal);
  const row = db.one<{id: string; request_hash: string}>(
    'SELECT id,request_hash FROM ns_posts WHERE owner_tenant=? AND owner_subject=? AND idem_key=?', o.tenant_id, o.sub, key);
  if (!row) throw new NativeError('not_found');
  if (row.request_hash !== hash) throw new NativeError('idempotency');
  return db.ownedPost(o, row.id);
}

// Both branches start at partial, nonterminal target indexes. Historical
// terminal posts never form the outer side of the dispatcher scan. An expired
// processing window bypasses busy-account/cooldown/identity guards only to let
// the unchanged worker durably quarantine it without contacting a provider.
const dueEligibility = `t.status IN ('queued','retrying','processing') AND t.next_at<=?
  AND EXISTS (SELECT 1 FROM ns_accounts a WHERE a.id=t.account_id AND a.status='active')
  AND (t.processing_at<=? OR (
    NOT EXISTS (SELECT 1 FROM ns_targets busy WHERE busy.account_id=t.account_id
      AND busy.status='running' AND busy.lease_until>?)
    AND NOT EXISTS (SELECT 1 FROM ns_pacing budget WHERE budget.account_id=t.account_id
      AND budget.scope='platform:'||t.platform AND budget.next_at>?)
    AND NOT EXISTS (SELECT 1 FROM ns_accounts a JOIN ns_locks l
      ON l.key='identity:'||json_array(a.platform,a.provider_id) WHERE a.id=t.account_id)))`;
const ordinaryDueEligibility = `${dueEligibility} AND json_extract(t.body,'$.single_event_window') IS NULL
  AND json_extract(t.body,'$.backroom_activity') IS NULL`;
const backroomDueEligibility = `${dueEligibility} AND (
  (json_extract(t.body,'$.single_event_window') IS NULL AND json_extract(t.body,'$.backroom_activity') IS NULL)
  OR (json_extract(t.body,'$.single_event_window')=${BACKROOM_ACTIVITY_QUEUE_FENCE} AND json_type(t.body,'$.backroom_activity')='object'))`;

function dueArgs(db: NativeDatabase) { return [db.now, db.now - DAY_MS, db.now, db.now]; }
export interface LifecycleQueueSelection {
  platform?: 'x' | 'tiktok';
  tenant: string;
  owner: string;
  account: string;
  provider: string;
  key: string;
  hash: string;
}

export function lifecycleTarget(db: NativeDatabase, selection: LifecycleQueueSelection): Target | undefined {
  const platform = selection.platform ?? 'x';
  const row = db.one<{body: string}>(`SELECT t.body FROM ns_posts p
    JOIN ns_targets t ON t.post_id=p.id JOIN ns_accounts a ON a.id=t.account_id
    WHERE p.owner_tenant=? AND p.owner_subject=? AND p.idem_key=? AND p.request_hash=?
      AND a.id=? AND a.platform=? AND a.provider_id=? AND t.platform=?
      AND a.owner_tenant=p.owner_tenant AND a.owner_subject=p.owner_subject
      AND (SELECT count(*) FROM ns_targets WHERE post_id=p.id)=1`,
    selection.tenant, selection.owner, selection.key, selection.hash, selection.account, platform, selection.provider, platform);
  return row ? JSON.parse(row.body) as Target : undefined;
}

export function lifecycleTargetReceipt(db: NativeDatabase, selection: LifecycleQueueSelection) {
  const target = lifecycleTarget(db, selection);
  if (!target) return {found: false};
  const publishId = selection.platform === 'tiktok' && tikTokPoll(target.progress) ? target.progress.data.publish_id as string : null;
  return {
    found: true,
    post_id: typeof target.post_id === 'string' && /^post_[A-Za-z0-9_-]{24}$/.test(target.post_id) ? target.post_id : null,
    target_id: typeof target.id === 'string' && /^target_[A-Za-z0-9_-]{24}$/.test(target.id) ? target.id : null,
    status: target.status === 'running' || FINISH_STATUSES.includes(target.status) ? target.status : null,
    attempts: Number.isSafeInteger(target.attempts) && target.attempts >= 0 ? target.attempts : null,
    remote_id: typeof target.remote_id === 'string' && (/^\d{1,32}$/.test(target.remote_id) || target.remote_id === publishId)
      ? target.remote_id : null,
    ...(selection.platform === 'tiktok' && {publish_id: publishId}),
    single_event_window: Number.isSafeInteger(target.single_event_window) ? target.single_event_window : null,
  };
}

function claimTarget(db: NativeDatabase, target: Target, leaseMS: number) {
  target.status = 'running'; target.lease_token = db.randomToken(); target.lease_until = db.iso(db.now + leaseMS);
  target.started_at = db.millis(target.started_at) === null ? db.iso() : target.started_at;
  target.attempts = integer(target.attempts) + 1;
  db.putTarget(target); db.event(target.post_id, target.id, target.account_id, 'target.claimed'); db.refreshPost(target.post_id);
  return {...target, claimed_at: db.iso()};
}

export function claimLifecycleTarget(db: NativeDatabase, selection: LifecycleQueueSelection, expiresAt: number, nanoseconds: unknown) {
  const target = lifecycleTarget(db, selection);
  if (target?.backroom_activity != null) throw new NativeError('no_work');
  if (selection.platform === 'tiktok') {
    const fresh = target?.single_event_window === expiresAt && target.status === 'queued' && target.attempts === 0 && pristine(target);
    const polling = target?.status === 'processing' && Number.isSafeInteger(target.single_event_window)
      && target.single_event_window <= expiresAt && target.single_provider_attempted === true && tikTokPoll(target.progress)
      && target.progress.data.owner_id === selection.provider;
    if (!target || (!fresh && !polling) || db.now + 180_000 >= expiresAt
      || !db.one(`SELECT 1 FROM ns_targets t WHERE t.id=? AND ${dueEligibility}`, target.id, ...dueArgs(db))) {
      throw new NativeError('no_work');
    }
    target.single_attempt = true;
    return claimTarget(db, target, duration(nanoseconds, true));
  }
  // Only the original attempt is allowed. In particular, never recover any
  // expired lease here: its previous external result could still be unknown.
  if (!target || target.single_event_window !== expiresAt || target.status !== 'queued' || target.attempts !== 0 || !pristine(target)
    || target.content.reply != null || target.content.media?.length
    || !target.content.publish_before || date(db, target.content.publish_before) <= db.now
    || !db.one(`SELECT 1 FROM ns_targets t WHERE t.id=? AND ${dueEligibility}`, target.id, ...dueArgs(db))) {
    throw new NativeError('no_work');
  }
  target.single_attempt = true;
  return claimTarget(db, target, duration(nanoseconds, true));
}

function tikTokPoll(value: any): boolean {
  const id = value?.data?.publish_id;
  return value?.stage === 'tiktok_poll' && value.unsafe !== true && value.data?.version === 1
    && string(id) && id.length > 0 && new TextEncoder().encode(id).byteLength <= 64 && !/[\x00-\x1f\x7f]/.test(id);
}
function sameTikTokBinding(first: any, second: any): boolean {
  return first?.data?.version === 1 && second?.data?.version === 1
    && first.data.owner_id === second.data.owner_id && first.data.content_hash === second.data.content_hash;
}
function sameTikTokPoll(first: any, second: any): boolean {
  return tikTokPoll(first) && tikTokPoll(second) && sameTikTokBinding(first, second)
    && first.data.publish_id === second.data.publish_id;
}

function recover(db: NativeDatabase, postID: string): boolean {
  const expired = db.rows<{body: string}>(
    "SELECT body FROM ns_targets WHERE post_id=? AND status='running' AND lease_until<=? ORDER BY lease_until,id", postID, db.now);
  for (const row of expired) {
    const t = JSON.parse(row.body) as Target;
    const a = db.account(t.account_id);
    if (t.single_attempt || t.progress?.unsafe || (a.status !== 'active' && known(t.progress))) t.status = 'needs_attention';
    else if (a.status === 'disconnected') t.status = 'cancelled';
    else if (a.status === 'reauth_required') t.status = 'failed';
    else t.status = known(t.progress) ? 'processing' : 'queued';
    clearLease(t);
    t.next_attempt_at = db.iso();
    t.last_error = t.progress?.unsafe
      ? 'worker lease expired during an uncertain provider operation; reconciliation required'
      : t.single_attempt ? 'isolated publication attempt ended without a terminal receipt'
        : a.status !== 'active' ? 'worker lease expired after account access was disabled'
        : 'worker lease expired; safe checkpoint recovered';
    db.putTarget(t);
    db.event(postID, t.id, t.account_id, PENDING.includes(t.status) ? 'target.lease_recovered' : `target.${t.status}`, 'expired worker lease recovered');
  }
  if (expired.length) db.refreshPost(postID);
  return expired.length > 0;
}

function eventsPage(db: NativeDatabase, principal: any, postID: string, after: number, count: number) {
  const afterID = integer(after);
  const limit = Math.min(count > 0 ? integer(count, 1) : 100, 200);
  db.ownedPost(owner(principal), postID);
  const rows = db.rows<{id: number; target_id: string | null; kind: string; detail: string; created_at: number}>(
    'SELECT id,target_id,kind,detail,created_at FROM ns_events WHERE post_id=? AND id>? ORDER BY id LIMIT ?', postID, afterID, limit + 1);
  const events = rows.slice(0, limit).map(row => ({id: row.id, target_id: row.target_id || '', kind: row.kind, detail: row.detail, created_at: db.iso(row.created_at)}));
  return {events, next_after_id: events.at(-1)?.id ?? afterID, has_more: rows.length > limit};
}

function claimOrdinaryTarget(db: NativeDatabase, nanoseconds: unknown, eligibility: string) {
  const leaseMS = duration(nanoseconds, true);
  let recovered = false;
  for (;;) {
    const candidate = db.one<{post_id: string}>(`SELECT post_id FROM (
      SELECT t.post_id,t.next_at AS due_at,t.id FROM ns_targets t WHERE ${eligibility}
      UNION ALL SELECT t.post_id,t.lease_until AS due_at,t.id FROM ns_targets t WHERE t.status='running' AND t.lease_until<=?
    ) ORDER BY due_at,post_id,id LIMIT 1`, ...dueArgs(db), db.now);
    if (!candidate) {
      // Quarantining an expired unsafe lease is a committed transition even
      // when no remaining target can be claimed (as in Postgres claimOnce).
      throw new NativeError('no_work', undefined, undefined, recovered);
    }
    recovered = recover(db, candidate.post_id) || recovered;
    const row = db.one<{body: string}>(`SELECT t.body FROM ns_targets t WHERE t.post_id=? AND ${eligibility}
      ORDER BY t.next_at,t.position LIMIT 1`, candidate.post_id, ...dueArgs(db));
    if (!row) continue;
    // ClaimedAt is authoritative current database time, not persisted age.
    return claimTarget(db, JSON.parse(row.body) as Target, leaseMS);
  }
}

export const backroomActivityClaimHandlers: NativeHandlers = {
  Claim(db, [nanoseconds]) {
    return claimOrdinaryTarget(db, nanoseconds, backroomDueEligibility);
  },
};

export const jobHandlers: NativeHandlers = {
  LookupIdempotency(db, [principal, key, hash]) { return lookup(db, principal, key, hash); },
  CreatePost(db, [input, key, hash]) {
    const o = owner(input?.owner);
    if (!string(input.id) || !input.id || !string(key) || !key || !string(hash) || !hash
      || !Array.isArray(input.targets) || !input.targets.length) conflict();
    const at = date(db, input.publish_at);
    const existing = db.one<{id: string}>('SELECT id FROM ns_posts WHERE owner_tenant=? AND owner_subject=? AND idem_key=?', o.tenant_id, o.sub, key);
    if (existing) return {post: lookup(db, o, key, hash), created: false};
    if (db.one('SELECT id FROM ns_posts WHERE id=?', input.id)) conflict();
    db.queueCapacity(o, input.targets.length);
    const accounts = new Set<string>();
    const ids = new Set<string>();
    const targets: Target[] = input.targets.map((t: any, position: number) => {
      if (!string(t?.id) || !t.id || !string(t.account_id) || !t.account_id
        || accounts.has(t.account_id) || ids.has(t.id) || db.one('SELECT id FROM ns_targets WHERE id=?', t.id)) conflict();
      accounts.add(t.account_id); ids.add(t.id);
      const a = db.ownedAccount(o, t.account_id);
      if (a.status !== 'active' || a.platform !== t.platform || !t.content || typeof t.content !== 'object' || Array.isArray(t.content)) conflict();
      const queued: Target = {id: t.id, post_id: input.id, account_id: t.account_id, platform: t.platform, content: structuredClone(t.content), position,
        status: 'queued', progress: {}, attempts: 0, failures: 0, next_attempt_at: db.iso(at), started_at: null,
        processing_started_at: null, remote_id: '', remote_url: '', last_error: '', warnings: [], lease_token: '', lease_until: null};
      if (t.backroom_activity != null) {
        if (input.targets.length !== 1) conflict();
        queued.backroom_activity = structuredClone(t.backroom_activity);
        bindBackroomActivityTarget(db, o, queued, key, hash);
      }
      return queued;
    });
    const post: Post = {id: input.id, owner: structuredClone(o), publish_at: db.iso(at), timezone: input.timezone || '',
      status: 'queued', version: 1, created_at: db.iso(), targets: []};
    db.putPost(post, key, hash);
    for (const target of targets) {
      db.putTarget(target);
      db.event(post.id, target.id, target.account_id, 'target.queued');
    }
    db.event(post.id, '', '', 'post.created');
    return {post: db.ownedPost(o, post.id), created: true};
  },
  GetPost(db, [principal, id]) { return db.ownedPost(owner(principal), id); },
  ListPosts(db, [principal, requested]) {
    const o = owner(principal);
    const limit = Math.min(requested > 0 ? integer(requested, 1) : 100, 1000);
    return db.rows<{id: string}>('SELECT id FROM ns_posts WHERE owner_tenant=? AND owner_subject=? ORDER BY created_at DESC,id LIMIT ?',
      o.tenant_id, o.sub, limit).map(row => db.ownedPost(o, row.id));
  },
  CancelPost(db, [principal, id]) {
    const o = owner(principal);
    db.ownedPost(o, id);
    let changed = false;
    for (const t of db.targets(id)) if (['queued', 'retrying'].includes(t.status) && pristine(t)) {
      t.status = 'cancelled'; t.last_error = ''; clearLease(t); db.putTarget(t);
      db.event(id, t.id, t.account_id, 'target.cancelled', 'cancellation requested by owner'); changed = true;
    }
    if (changed) { db.refreshPost(id); db.event(id, '', '', 'post.cancelled', 'pending deliveries cancelled'); }
    return db.ownedPost(o, id);
  },
  ReschedulePost(db, [principal, id, version, at, zone]) {
    const o = owner(principal);
    const when = date(db, at);
    const p = db.ownedPost(o, id);
    if (p.version !== integer(version, 1) || !string(zone)) conflict();
    const targets = db.targets(id);
    if (targets.some(t => t.single_event_window != null || db.millis(t.started_at) !== null || !['queued', 'retrying'].includes(t.status) || !pristine(t))) conflict();
    p.publish_at = db.iso(when); p.timezone = zone; p.version++;
    db.putPost(p);
    for (const t of targets) { t.next_attempt_at = db.iso(when); db.putTarget(t); }
    db.event(id, '', '', 'post.rescheduled', db.iso(when));
    return db.ownedPost(o, id);
  },
  RetryTarget(db, [principal, postID, targetID]) {
    const o = owner(principal);
    db.ownedPost(o, postID);
    const t = targetForPost(db, postID, targetID);
    if (t.single_event_window != null || t.status !== 'failed' || !pristine(t) || db.account(t.account_id).status !== 'active') conflict();
    db.queueCapacity(o, 1);
    Object.assign(t, {status: 'queued', progress: {}, failures: 0, next_attempt_at: db.iso(), last_error: '', warnings: [],
      remote_id: '', remote_url: '', processing_started_at: null});
    clearLease(t); db.putTarget(t);
    db.event(postID, t.id, t.account_id, 'target.retried', 'safe failure retried by owner'); db.refreshPost(postID);
    return db.ownedPost(o, postID);
  },
  ResolveTarget(db, [principal, postID, targetID, resolution]) {
    const o = owner(principal);
    if (!resolution || !string(resolution.note) || !resolution.note.trim()
      || !['confirm_published', 'confirm_not_published', 'resume_processing'].includes(resolution.action)) conflict();
    if (resolution.action === 'confirm_published' && (!string(resolution.remote_id) || !resolution.remote_id.trim())) conflict();
    db.ownedPost(o, postID);
    const t = targetForPost(db, postID, targetID);
    if (t.status !== 'needs_attention') conflict();
    if (resolution.action === 'resume_processing') {
      if (t.single_event_window != null || t.progress?.unsafe || !known(t.progress) || db.account(t.account_id).status !== 'active') conflict();
      db.queueCapacity(o, 1);
      Object.assign(t, {status: 'processing', failures: 0, next_attempt_at: db.iso(), last_error: '', processing_started_at: db.iso()});
    } else {
      const published = resolution.action === 'confirm_published';
      Object.assign(t, {status: published ? 'published' : 'failed', progress: {}, remote_id: published ? resolution.remote_id : '',
        remote_url: published ? resolution.remote_url || '' : '', last_error: ''});
      if (!published) t.processing_started_at = null;
    }
    clearLease(t); db.putTarget(t);
    db.event(postID, t.id, t.account_id, `target.${resolution.action}`, resolution.note); db.refreshPost(postID);
    return db.ownedPost(o, postID);
  },
  ListEvents(db, [principal, postID]) { return eventsPage(db, principal, postID, 0, 100).events; },
  ListEventsPage(db, [principal, postID, afterID, limit]) { return eventsPage(db, principal, postID, afterID, limit); },
  Claim(db, [nanoseconds]) {
    return claimOrdinaryTarget(db, nanoseconds, ordinaryDueEligibility);
  },
  Heartbeat(db, [id, token, nanoseconds]) {
    const ms = duration(nanoseconds, true);
    const t = leased(db, id, token);
    t.lease_until = db.iso(Math.max(date(db, t.lease_until), db.now + ms)); db.putTarget(t);
    return null;
  },
  SaveProgress(db, [id, token, value]) {
    const next = progress(value);
    const t = leased(db, id, token);
    if (t.backroom_activity && next.stage === 'x.create' && next.unsafe === true) {
      const deadline = db.millis(t.content.publish_before);
      if (t.single_event_window !== BACKROOM_ACTIVITY_QUEUE_FENCE || deadline === null || deadline <= db.now) conflict();
    }
    if (t.single_attempt && next.stage === 'x.create' && next.unsafe === true) {
      if (t.single_provider_attempted) conflict();
      t.single_provider_attempted = true;
    }
    if (t.single_attempt && t.platform === 'tiktok') {
      if (next.stage === 'tiktok_init' && next.unsafe === true) {
        if (t.single_provider_attempted || !pristine(t) || next.data?.version !== 1
          || next.data.owner_id !== db.account(t.account_id).identity.id || next.data.publish_id !== undefined
          || !string(next.data.content_hash) || !/^[a-f0-9]{64}$/.test(next.data.content_hash)) conflict();
        t.single_provider_attempted = true;
      } else if (tikTokPoll(next)) {
        const fromInit = t.progress?.stage === 'tiktok_init' && t.progress.unsafe === true && sameTikTokBinding(t.progress, next);
        if (!t.single_provider_attempted || (!fromInit && !sameTikTokPoll(t.progress, next))) conflict();
      } else if (next.unsafe || known(next) || tikTokPoll(t.progress)) {
        conflict();
      }
    }
    t.progress = next;
    t.processing_started_at = next.unsafe || known(next) ? t.processing_started_at || db.iso() : null;
    db.putTarget(t);
    db.event(t.post_id, t.id, '', 'target.checkpoint', next.unsafe ? 'unsafe checkpoint saved before external mutation' : 'safe checkpoint saved');
    return null;
  },
  FinishTarget(db, [id, token, input]) {
    if (!input || !FINISH_STATUSES.includes(input.Status)) conflict();
    if (input.Status === 'published' && (!string(input.RemoteID) || !input.RemoteID.trim())) conflict();
    const retryMS = duration(input.RetryAfter ?? 0);
    const f = {...input, Progress: progress(input.Progress || {}), Warnings: input.Warnings || [], Error: input.Error || '',
      RemoteID: input.RemoteID || '', RemoteURL: input.RemoteURL || ''};
    if (!Array.isArray(f.Warnings) || f.Warnings.some((v: unknown) => !string(v))) conflict();
    const t = leased(db, id, token);
    if (f.Status === 'published') f.Progress.unsafe = false;
    else if (t.progress?.unsafe || f.Progress.unsafe) {
      f.Status = 'needs_attention';
      if (t.progress?.unsafe) f.Progress = t.progress;
      f.Error ||= 'provider outcome is uncertain; reconciliation required';
    }
    if (f.Status !== 'published' && known(t.progress) && !known(f.Progress)) f.Progress = t.progress;
    if (known(f.Progress)) {
      if (['queued', 'retrying'].includes(f.Status)) f.Status = 'processing';
      if (['failed', 'cancelled'].includes(f.Status)) {
        f.Status = 'needs_attention'; f.Error ||= 'provider work has started; reconciliation required';
      }
    }
    if (PENDING.includes(f.Status)) {
      const accountStatus = db.account(t.account_id).status;
      if (accountStatus !== 'active') {
        f.Status = f.Status === 'processing' || known(f.Progress) ? 'needs_attention' : accountStatus === 'disconnected' ? 'cancelled' : 'failed';
        f.Error = 'account access is disabled; delivery stopped';
      }
    }
    const scopedTikTok = t.single_attempt && t.platform === 'tiktok';
    const continuingTikTok = scopedTikTok && t.single_provider_attempted && sameTikTokPoll(t.progress, f.Progress);
    if (scopedTikTok && ((tikTokPoll(t.progress) || f.Status === 'published') && !continuingTikTok)) conflict();
    if (t.single_attempt && PENDING.includes(f.Status) && !(continuingTikTok && f.Status === 'processing')) {
      f.Status = known(f.Progress) ? 'needs_attention' : 'failed';
      f.Error ||= 'isolated publication stopped after its first attempt';
    }
    const started = db.millis(t.processing_started_at) ?? db.now;
    let nextAt = retryMS > 0 ? db.now + retryMS : db.millis(f.NextAttemptAt) ?? db.now;
    if (PENDING.includes(f.Status) && (f.Progress.unsafe || known(f.Progress))) nextAt = Math.min(nextAt, started + DAY_MS);
    Object.assign(t, {status: f.Status, progress: f.Progress, next_attempt_at: db.iso(nextAt), remote_id: f.RemoteID,
      remote_url: f.RemoteURL, last_error: f.Error, warnings: f.Warnings, failures: integer(t.failures) + (f.CountFailure ? 1 : 0)});
    if (f.Progress.unsafe || known(f.Progress)) t.processing_started_at = db.iso(started);
    clearLease(t); db.putTarget(t);
    db.event(t.post_id, t.id, t.account_id, `target.${f.Status}`, f.Error); db.refreshPost(t.post_id);
    return null;
  },
};

export function lifecycleEventHandlers(selection: LifecycleQueueSelection | null, expiresAt: number): NativeHandlers {
  return {
    Claim(db, [lease]) {
      if (!selection) throw new NativeError('no_work');
      return claimLifecycleTarget(db, selection, expiresAt, lease);
    },
    CreatePost(db, args) {
      if (args[0]?.targets?.some((t: Target) => t.backroom_activity != null)) conflict();
      if (!selection) conflict();
      const result = jobHandlers.CreatePost(db, args) as {created: boolean};
      if (result.created) {
        const target = lifecycleTarget(db, selection);
        if (!target) conflict();
        target.single_event_window = expiresAt;
        db.putTarget(target);
      }
      return result;
    },
  };
}
