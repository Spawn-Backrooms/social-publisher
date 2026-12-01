import {identityKey, NativeDatabase, NativeError, RECEIPT_RETENTION_MS, sameOwner, validOwner, validPlatform} from './database.ts';
import type {NativeHandlers, Wire} from './database.ts';

const MINUTE = 60_000, DAY = 86_400_000;
function duration(ns: unknown, zero = true, maximum = 90 * DAY): number {
  if (typeof ns !== 'number' || !Number.isSafeInteger(ns) || ns < 0 || (!zero && ns === 0) || ns / 1e6 > maximum) throw new NativeError('conflict');
  return Math.ceil(ns / 1e6);
}
function eventRetentionDuration(ns: unknown): number {
  if (typeof ns === 'number') {
    if (!Number.isSafeInteger(ns) || ns < 0) throw new NativeError('conflict');
    ns = String(ns);
  }
  if (typeof ns !== 'string' || !/^(?:0|[1-9][0-9]{0,18})$/.test(ns)) throw new NativeError('conflict');
  const exact = BigInt(ns);
  if (exact === 0n) return 90 * DAY;
  if (exact < BigInt(7 * DAY) * 1_000_000n || exact > BigInt(3650 * DAY) * 1_000_000n) throw new NativeError('conflict');
  return Number((exact + 999_999n) / 1_000_000n);
}
function limits(input: Wire = {}): {rate: number; owner: number; account: number} {
  const normalize = (value: unknown, fallback: number) => {
    value ??= 0;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new NativeError('conflict');
    return value || fallback;
  };
  return {rate: normalize(input.RequestsPerMinute, 60), owner: normalize(input.OwnerConcurrency, 4), account: normalize(input.AccountConcurrency, 1)};
}
function owner(owner: Wire): void { if (!validOwner(owner)) throw new NativeError('conflict'); }
function bounded(value: number, limit: number): Wire { return {value: Math.min(value, limit), capped: value > limit}; }
function processStatus(db: NativeDatabase, body: Wire, heartbeat: number, worker: number): Wire {
  const last = db.millis(body.last_seen_at)!;
  const start = db.millis(body.started_at)!;
  const progress = db.millis(body.worker_progress_at);
  return {...body, heartbeat_fresh: last >= db.now - heartbeat, worker_progress_fresh: progress !== null && progress >= db.now - worker,
    worker_starting: ['worker','serve'].includes(body.role) && body.worker_progress_sequence === 0 && progress === null && db.now < start + worker};
}
const zeroPool = () => ({max_conns: 0, total_conns: 0, acquired_conns: 0, idle_conns: 0, constructing_conns: 0, acquire_count: 0, empty_acquire_count: 0, canceled_acquire_count: 0, acquire_duration_seconds: 0, empty_acquire_wait_seconds: 0});

export const nativeOperations: NativeHandlers = {
  Ping(db) { return db.checkSchema(); },
  AcquireIdentityGuard(db, [platform, providerID, clientToken]) {
    if (!validPlatform(platform) || typeof providerID !== 'string' || !providerID) throw new NativeError('conflict');
    const key = identityKey(platform, providerID);
    if (db.one('SELECT key FROM ns_locks WHERE key=?', key)) throw new NativeError('account_busy');
    if (clientToken !== undefined && (typeof clientToken !== 'string' || !/^[0-9a-f]{64}$/.test(clientToken))) throw new NativeError('conflict');
    const token = clientToken ?? db.randomToken();
    db.rows('INSERT INTO ns_locks(key,token,session) VALUES (?,?,?)', key, token, db.session());
    return {key, token};
  },
  ProbeIdentityGuard(db, [key, token]) {
    const row = db.one<{token: string; session: string}>('SELECT token,session FROM ns_locks WHERE key=?', key);
    if (!row || row.token !== token || row.session !== db.session()) throw new NativeError('lease_lost');
    return null;
  },
  ReleaseIdentityGuard(db, [key, token]) {
    const row = db.one<{token: string; session: string}>('SELECT token,session FROM ns_locks WHERE key=?', key);
    if (!row || row.token !== token || row.session !== db.session()) throw new NativeError('lease_lost');
    db.rows('DELETE FROM ns_locks WHERE key=? AND token=? AND session=?', key, token, db.session());
    return null;
  },
  ReserveProviderRequest(db, [accountID, scope, ns]) {
    const spacing = duration(ns, true, DAY);
    if (typeof accountID !== 'string' || !accountID || typeof scope !== 'string' || !scope || scope.length > 128) throw new NativeError('conflict');
    db.account(accountID);
    const existing = db.one<{next_at: number}>('SELECT next_at FROM ns_pacing WHERE account_id=? AND scope=?', accountID, scope);
    if (existing && existing.next_at > db.now) return (existing.next_at - db.now) * 1e6;
    db.rows('INSERT INTO ns_pacing(account_id,scope,next_at) VALUES (?,?,?) ON CONFLICT(account_id,scope) DO UPDATE SET next_at=excluded.next_at', accountID, scope, db.now + spacing);
    return 0;
  },
  SetProviderCooldown(db, [accountID, scope, ns]) {
    const delay = duration(ns, false, DAY);
    if (typeof accountID !== 'string' || !accountID || typeof scope !== 'string' || !scope || scope.length > 128) throw new NativeError('conflict');
    db.account(accountID);
    const existing = db.one<{next_at: number}>('SELECT next_at FROM ns_pacing WHERE account_id=? AND scope=?', accountID, scope);
    const next = Math.max(existing?.next_at ?? 0, db.now + delay);
    db.rows('INSERT INTO ns_pacing(account_id,scope,next_at) VALUES (?,?,?) ON CONFLICT(account_id,scope) DO UPDATE SET next_at=excluded.next_at', accountID, scope, next);
    return (next - db.now) * 1e6;
  },
  AdmitRequest(db, [principal, input]) {
    owner(principal); const limit = limits(input);
    const budget = db.one<{window_at: number; count: number}>('SELECT window_at,count FROM ns_budgets WHERE owner_tenant=? AND owner_subject=?', principal.tenant_id, principal.sub);
    const window = budget && budget.window_at + MINUTE > db.now ? budget.window_at : db.now;
    const count = window === budget?.window_at ? budget!.count : 0;
    if (count >= limit.rate) throw new NativeError('admission', 'request_rate', (window + MINUTE - db.now) * 1e6);
    const active = db.one<{n: number; first: number | null}>('SELECT count(*) AS n,min(expires_at) AS first FROM ns_admissions WHERE owner_tenant=? AND owner_subject=? AND scope_kind=\'request\' AND expires_at>?', principal.tenant_id, principal.sub, db.now)!;
    if (active.n >= limit.owner) throw new NativeError('admission', 'owner_concurrency', ((active.first ?? db.now + 1000) - db.now) * 1e6);
    const token = db.randomToken(), expiry = db.now + 95_000;
    db.rows('INSERT INTO ns_admissions(token,owner_tenant,owner_subject,scope_kind,scope_key,expires_at) VALUES (?,?,?,\'request\',\'\',?)', token, principal.tenant_id, principal.sub, expiry);
    db.rows('INSERT INTO ns_budgets(owner_tenant,owner_subject,window_at,count) VALUES (?,?,?,?) ON CONFLICT(owner_tenant,owner_subject) DO UPDATE SET window_at=excluded.window_at,count=excluded.count', principal.tenant_id, principal.sub, window, count + 1);
    return {Token: token, ExpiresAt: db.iso(expiry)};
  },
  AdmitProviderOperation(db, [principal, platform, providerID, input]) {
    owner(principal); const limit = limits(input);
    if (!validPlatform(platform) || typeof providerID !== 'string' || !providerID) throw new NativeError('conflict');
    const existing = db.one<{owner_tenant: string; owner_subject: string}>('SELECT owner_tenant,owner_subject FROM ns_accounts WHERE platform=? AND provider_id=?', platform, providerID);
    if (existing && !sameOwner(principal, {tenant_id: existing.owner_tenant, sub: existing.owner_subject})) throw new NativeError('not_found');
    const key = JSON.stringify([platform, providerID]);
    const active = db.one<{n: number; first: number | null}>('SELECT count(*) AS n,min(expires_at) AS first FROM ns_admissions WHERE scope_kind=\'account\' AND scope_key=? AND expires_at>?', key, db.now)!;
    if (active.n >= limit.account) throw new NativeError('admission', 'account_concurrency', ((active.first ?? db.now + 1000) - db.now) * 1e6);
    const token = db.randomToken(), expiry = db.now + 95_000;
    db.rows('INSERT INTO ns_admissions(token,owner_tenant,owner_subject,scope_kind,scope_key,expires_at) VALUES (?,?,?,\'account\',?,?)', token, principal.tenant_id, principal.sub, key, expiry);
    return {Token: token, ExpiresAt: db.iso(expiry)};
  },
  ReleaseAdmission(db, [principal, token]) {
    owner(principal); if (typeof token !== 'string' || !token) throw new NativeError('conflict');
    db.rows('DELETE FROM ns_admissions WHERE token=? AND owner_tenant=? AND owner_subject=?', token, principal.tenant_id, principal.sub); return null;
  },
  RecordProcessHeartbeat(db, [heartbeat]) {
    const id = heartbeat?.InstanceID, role = heartbeat?.Role, revision = heartbeat?.BuildRevision, sequence = heartbeat?.WorkerProgressSequence;
    if (typeof id !== 'string' || !id || id.length > 200 || typeof revision !== 'string' || !revision || revision.length > 200 || !['api','worker','serve'].includes(role) || !Number.isSafeInteger(sequence) || sequence < 0 || (role === 'api' && sequence !== 0)) throw new NativeError('conflict');
    const old = db.one<{body: string}>('SELECT body FROM ns_process WHERE instance_id=?', id);
    let body: Wire;
    if (old) {
      body = JSON.parse(old.body);
      if (body.role !== role || body.build_revision !== revision) throw new NativeError('conflict');
      if (sequence > body.worker_progress_sequence) body.worker_progress_at = db.iso();
      body.worker_progress_sequence = Math.max(sequence, body.worker_progress_sequence); body.last_seen_at = db.iso();
    } else body = {instance_id: id, role, build_revision: revision, started_at: db.iso(), last_seen_at: db.iso(), worker_progress_at: sequence > 0 ? db.iso() : null, worker_progress_sequence: sequence};
    db.rows('INSERT INTO ns_process(instance_id,body,last_at) VALUES (?,?,?) ON CONFLICT(instance_id) DO UPDATE SET body=excluded.body,last_at=excluded.last_at', id, JSON.stringify(body), db.now);
    return null;
  },
  OperationsSnapshot(db, [query = {}]) {
    if (!Number.isSafeInteger(query.Limit ?? 0)) throw new NativeError('conflict');
    const limit = Math.min(query.Limit > 0 ? query.Limit : 1000, 10_000);
    const heartbeat = duration(query.HeartbeatStaleAfter || 60_000_000_000, false, 365 * DAY);
    const worker = duration(query.WorkerStaleAfter || 780_000_000_000, false, 365 * DAY);
    const due = db.rows<{due_at: number}>(`SELECT due_at FROM (
      SELECT next_at AS due_at FROM ns_targets WHERE status IN ('queued','retrying','processing') AND next_at<=?
      UNION ALL SELECT lease_until AS due_at FROM ns_targets WHERE status='running' AND lease_until<=?
      ) ORDER BY due_at LIMIT ?`, db.now, db.now, limit + 1);
    const attention = db.rows('SELECT id FROM ns_targets WHERE status=\'needs_attention\' ORDER BY id LIMIT ?', limit + 1).length;
    const reauth = db.rows('SELECT id FROM ns_accounts WHERE status=\'reauth_required\' ORDER BY id LIMIT ?', limit + 1).length;
    const cooldowns = db.rows('SELECT account_id FROM ns_pacing WHERE next_at>? ORDER BY next_at,account_id,scope LIMIT ?', db.now, limit + 1).length;
    const rows = db.rows<{body: string}>('SELECT body FROM ns_process ORDER BY last_at DESC,instance_id LIMIT ?', limit + 1);
    const processes = {observed: Math.min(rows.length, limit), fresh_instances: 0, stale_instances: 0, fresh_workers: 0, stale_workers: 0, starting_workers: 0, truncated: rows.length > limit};
    for (const row of rows.slice(0, limit)) {
      const process = processStatus(db, JSON.parse(row.body), heartbeat, worker);
      if (process.heartbeat_fresh) processes.fresh_instances++; else processes.stale_instances++;
      if (['serve','worker'].includes(process.role)) {
        if (process.heartbeat_fresh && process.worker_starting) processes.starting_workers++;
        if (process.heartbeat_fresh && (process.worker_progress_fresh || process.worker_starting)) processes.fresh_workers++; else processes.stale_workers++;
      }
    }
    const local = query.InstanceID ? db.one<{body: string}>('SELECT body FROM ns_process WHERE instance_id=?', query.InstanceID) : undefined;
    return {database_time: db.iso(), local_process: local ? processStatus(db, JSON.parse(local.body), heartbeat, worker) : null,
      queue: {due_targets: bounded(due.length, limit), oldest_due_at: due.length ? db.iso(due[0].due_at) : null, oldest_due_age_seconds: due.length ? Math.max(0, (db.now - due[0].due_at) / 1000) : 0, needs_attention: bounded(attention, limit), reauth_required: bounded(reauth, limit), provider_cooldowns: bounded(cooldowns, limit)},
      processes, pools: {runtime: zeroPool(), account_locks: zeroPool()}};
  },
  RetainOperationalRecords(db, [policy = {}]) {
    const eventRetention = eventRetentionDuration(policy.EventRetention ?? '0');
    if (eventRetention < 7 * DAY || !Number.isSafeInteger(policy.BatchSize ?? 0) || (policy.BatchSize ?? 0) < 0) throw new NativeError('conflict');
    const batch = Math.min(policy.BatchSize || 500, 2000);
    const cursor = db.one<{after_at: number; after_id: number}>('SELECT after_at,after_id FROM ns_retention WHERE name=\'delivery_events\'');
    if (!cursor) throw new NativeError('conflict', 'schema_mismatch');
    const events = db.rows<{id: number; post_id: string; created_at: number}>(`SELECT id,post_id,created_at FROM ns_events WHERE target_id IS NOT NULL AND kind IN ('target.queued','target.claimed','target.checkpoint','target.processing','target.retrying','target.lease_recovered') AND created_at<? AND (created_at>? OR (created_at=? AND id>?)) ORDER BY created_at,id LIMIT ?`, db.now - eventRetention, cursor.after_at, cursor.after_at, cursor.after_id, batch);
    let deleted = 0;
    const eligible = new Map<string, boolean>();
    for (const event of events) {
      if (!eligible.has(event.post_id)) eligible.set(event.post_id, db.targets(event.post_id).every(t => ['published','failed','cancelled'].includes(t.status) && !t.progress?.unsafe && (t.status === 'published' || (!t.progress?.stage && t.progress?.data == null))));
      if (eligible.get(event.post_id)) { db.rows('DELETE FROM ns_events WHERE id=?', event.id); deleted++; }
    }
    const complete = events.length < batch, last = events.at(-1);
    db.rows('UPDATE ns_retention SET after_at=?,after_id=? WHERE name=\'delivery_events\'', complete ? -62135596800000 : last!.created_at, complete ? 0 : last!.id);
    const remove = (table: string, key: string, where: string, order: string, ...bindings: any[]) => {
      const candidates = db.rows<Record<string, any>>(`SELECT ${key} FROM ${table} WHERE ${where} ORDER BY ${order} LIMIT ?`, ...bindings, batch);
      for (const candidate of candidates) db.rows(`DELETE FROM ${table} WHERE ${key}=?`, candidate[key]);
      return candidates.length;
    };
    const admissions = remove('ns_admissions', 'token', 'expires_at<=?', 'expires_at,token', db.now);
    const budgets = db.rows<{owner_tenant: string; owner_subject: string}>('SELECT b.owner_tenant,b.owner_subject FROM ns_budgets b WHERE window_at<=? AND NOT EXISTS(SELECT 1 FROM ns_admissions a WHERE a.owner_tenant=b.owner_tenant AND a.owner_subject=b.owner_subject AND a.expires_at>?) ORDER BY window_at,owner_tenant,owner_subject LIMIT ?', db.now - MINUTE, db.now, batch);
    for (const row of budgets) db.rows('DELETE FROM ns_budgets WHERE owner_tenant=? AND owner_subject=?', row.owner_tenant, row.owner_subject);
    const oauth = remove('ns_oauth', 'state_hash', 'expires_at<=?', 'expires_at,state_hash', db.now);
    const pacing = db.rows<{account_id: string; scope: string}>('SELECT account_id,scope FROM ns_pacing WHERE next_at<=? ORDER BY next_at,account_id,scope LIMIT ?', db.now, batch);
    for (const row of pacing) db.rows('DELETE FROM ns_pacing WHERE account_id=? AND scope=?', row.account_id, row.scope);
    const heartbeats = remove('ns_process', 'instance_id', 'last_at<=?', 'last_at,instance_id', db.now - 7 * DAY);
    const receipts = remove('ns_receipts', 'request_id', 'created_at<=?', 'created_at,request_id', db.now - RECEIPT_RETENTION_MS);
    return {at: db.iso(), event_candidates_scanned: events.length, events_deleted: deleted, event_sweep_complete: complete, admissions_deleted: admissions, owner_budgets_deleted: budgets.length, oauth_states_deleted: oauth, provider_pacing_deleted: pacing.length, heartbeats_deleted: heartbeats, receipts_deleted: receipts};
  },
};
