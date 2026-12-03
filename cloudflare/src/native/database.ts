// This store is owned by the existing single PublisherContainer Durable Object.
// Every operation, including its replay receipt, commits in one synchronous SQLite transaction.
export type Wire = Record<string, any>;
export type Account = Wire;
export type Post = Wire;
export type Target = Wire;
export type NativeHandlers = Record<string, (db: NativeDatabase, args: any[]) => unknown>;
export type HeldSessionPurpose = 'x-reconnect-session' | 'single-lifecycle-event-session';
export interface NativeStorage {
  sql: {exec(query: string, ...bindings: any[]): Iterable<any> | {toArray(): any[]}};
  transactionSync<T>(callback: () => T): T;
}
export interface NativeQueueSnapshot {
  complete: true;
  database_time: string;
  total_targets: number;
  automatic_targets: number;
  counts: Record<'queued' | 'retrying' | 'processing' | 'running' | 'published' | 'failed' | 'needs_attention' | 'cancelled', number>;
}
export interface NativeEnvelope {
  v: 1; request_id: string; issued_at_ms: number; session: string;
  op: string; args: any[]; fences: {key: string; token: string}[];
}
export type NativeResponse = {ok: true; result: unknown} | {ok: false; error: string; reason?: string; retry_after_ns?: number};
export class NativeError extends Error {
  constructor(public code: string, public reason?: string, public retryAfterNs?: number, public commit = false) {
    super(code);
  }
}
export const REQUEST_MAX_AGE_MS = 5 * 60_000;
export const RECEIPT_RETENTION_MS = 24 * 60 * 60_000;
export const MAX_RPC_BYTES = 2_097_152;
export const MAX_RESPONSE_BYTES = 2_097_152;
const FUTURE_SKEW_MS = 30_000;
// Account and OAuth responses can carry encrypted credentials/verifiers. Never
// duplicate them in replay storage: disconnect/consume must erase every copy.
const RECEIPT_OPERATIONS = new Set([
  'AcquireIdentityGuard', 'ReleaseIdentityGuard', 'PutOAuthState', 'SaveToken',
  'BeginTokenRefresh', 'ClearTokenRefresh', 'MarkReauth', 'ReserveProviderRequest',
  'SetProviderCooldown', 'AdmitRequest', 'AdmitProviderOperation', 'ReleaseAdmission',
  'CreatePost', 'CancelPost', 'ReschedulePost', 'RetryTarget', 'ResolveTarget',
  'Claim', 'Heartbeat', 'SaveProgress', 'FinishTarget', 'RecordProcessHeartbeat',
  'RetainOperationalRecords', 'SaveEngineeringDraft', 'SaveBackroomActivityDraft', 'AttachBackroomActivityEvidence',
]);
const SCHEMA = `
CREATE TABLE ns_schema(version INTEGER PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at INTEGER NOT NULL);
CREATE TABLE ns_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE ns_accounts(id TEXT PRIMARY KEY,owner_tenant TEXT NOT NULL,owner_subject TEXT NOT NULL,platform TEXT NOT NULL CHECK(platform IN ('x','tiktok','instagram')),provider_id TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('active','reauth_required','disconnected')),token_expires_at INTEGER,body TEXT NOT NULL CHECK(json_valid(body)),UNIQUE(platform,provider_id));
CREATE INDEX ns_accounts_owner ON ns_accounts(owner_tenant,owner_subject,id);
CREATE INDEX ns_accounts_refresh ON ns_accounts(platform,token_expires_at,id) WHERE status='active';
CREATE INDEX ns_accounts_reauth ON ns_accounts(id) WHERE status='reauth_required';
CREATE TABLE ns_oauth(state_hash TEXT PRIMARY KEY,cookie_hash TEXT NOT NULL,platform TEXT NOT NULL,expires_at INTEGER NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)));
CREATE INDEX ns_oauth_expiry ON ns_oauth(expires_at);
CREATE TABLE ns_posts(id TEXT PRIMARY KEY,owner_tenant TEXT NOT NULL,owner_subject TEXT NOT NULL,publish_at INTEGER NOT NULL,created_at INTEGER NOT NULL,idem_key TEXT NOT NULL,request_hash TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),UNIQUE(owner_tenant,owner_subject,idem_key));
CREATE INDEX ns_posts_owner ON ns_posts(owner_tenant,owner_subject,created_at DESC,id);
CREATE TABLE ns_targets(id TEXT PRIMARY KEY,post_id TEXT NOT NULL REFERENCES ns_posts(id),account_id TEXT NOT NULL REFERENCES ns_accounts(id),platform TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('queued','running','processing','retrying','published','failed','needs_attention','cancelled')),next_at INTEGER NOT NULL,lease_until INTEGER,processing_at INTEGER,position INTEGER NOT NULL CHECK(position>=0),body TEXT NOT NULL CHECK(json_valid(body)),UNIQUE(post_id,account_id),UNIQUE(post_id,position),CHECK((status='running' AND lease_until IS NOT NULL) OR (status<>'running' AND lease_until IS NULL)));
CREATE INDEX ns_targets_due ON ns_targets(next_at,post_id,id) WHERE status IN ('queued','retrying','processing');
CREATE INDEX ns_targets_expired ON ns_targets(lease_until,post_id,id) WHERE status='running';
CREATE INDEX ns_targets_account ON ns_targets(account_id,status,lease_until,post_id);
CREATE INDEX ns_targets_attention ON ns_targets(id) WHERE status='needs_attention';
CREATE TABLE ns_events(id INTEGER PRIMARY KEY AUTOINCREMENT,post_id TEXT REFERENCES ns_posts(id),target_id TEXT REFERENCES ns_targets(id),account_id TEXT REFERENCES ns_accounts(id),kind TEXT NOT NULL,detail TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE INDEX ns_events_post ON ns_events(post_id,id);
CREATE INDEX ns_events_retention ON ns_events(created_at,id) WHERE target_id IS NOT NULL AND kind IN ('target.queued','target.claimed','target.checkpoint','target.processing','target.retrying','target.lease_recovered');
CREATE TABLE ns_locks(key TEXT PRIMARY KEY,token TEXT NOT NULL,session TEXT NOT NULL);
CREATE TABLE ns_pacing(account_id TEXT NOT NULL REFERENCES ns_accounts(id),scope TEXT NOT NULL,next_at INTEGER NOT NULL,PRIMARY KEY(account_id,scope));
CREATE INDEX ns_pacing_due ON ns_pacing(next_at,account_id,scope);
CREATE TABLE ns_budgets(owner_tenant TEXT NOT NULL,owner_subject TEXT NOT NULL,window_at INTEGER NOT NULL,count INTEGER NOT NULL CHECK(count>=0),PRIMARY KEY(owner_tenant,owner_subject));
CREATE INDEX ns_budgets_retention ON ns_budgets(window_at,owner_tenant,owner_subject);
CREATE TABLE ns_admissions(token TEXT PRIMARY KEY,owner_tenant TEXT NOT NULL,owner_subject TEXT NOT NULL,scope_kind TEXT NOT NULL,scope_key TEXT NOT NULL,expires_at INTEGER NOT NULL);
CREATE INDEX ns_admissions_owner ON ns_admissions(owner_tenant,owner_subject,scope_kind,expires_at);
CREATE INDEX ns_admissions_scope ON ns_admissions(scope_kind,scope_key,expires_at);
CREATE INDEX ns_admissions_expiry ON ns_admissions(expires_at);
CREATE TABLE ns_process(instance_id TEXT PRIMARY KEY,body TEXT NOT NULL CHECK(json_valid(body)),last_at INTEGER NOT NULL);
CREATE INDEX ns_process_seen ON ns_process(last_at DESC,instance_id);
CREATE TABLE ns_receipts(request_id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,created_at INTEGER NOT NULL,response TEXT NOT NULL);
CREATE INDEX ns_receipts_age ON ns_receipts(created_at,request_id);
CREATE TABLE ns_retention(name TEXT PRIMARY KEY,after_at INTEGER NOT NULL,after_id INTEGER NOT NULL);
INSERT INTO ns_retention(name,after_at,after_id) VALUES ('delivery_events',-62135596800000,0);
`;
const MIGRATION_NAME = '0001_native_publisher';
const DRAFT_SCHEMA = 'CREATE TABLE ns_engineering_drafts(owner_tenant TEXT NOT NULL,owner_subject TEXT NOT NULL,milestone_id TEXT NOT NULL,milestone_ref TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),PRIMARY KEY(owner_tenant,owner_subject,milestone_id),UNIQUE(owner_tenant,owner_subject,milestone_ref));';
const DRAFT_MIGRATION_NAME = '0002_engineering_held_drafts';
const DRAFT_CHECKSUM = 'dbd4fe097603d50305779252e46acc4babcf5896f236bedc5e341e8361f1887b';
export const SCHEMA_CHECKSUM = '423989e389fd133c6fd7377fefb0f73481370f52d173a97d091d19c2849575be';
const encoder = new TextEncoder();
export async function sha256(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))), x => x.toString(16).padStart(2, '0')).join('');
}
function canonical(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}
function validateJSON(value: any, depth = 0): void {
  if (depth > 40 || (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))))) throw new NativeError('conflict');
  if (value && typeof value === 'object') for (const child of Object.values(value)) validateJSON(child, depth + 1);
}
export function validOwner(owner: Wire): boolean { return !!owner && typeof owner.tenant_id === 'string' && owner.tenant_id.length > 0 && typeof owner.sub === 'string' && owner.sub.length > 0; }
export function sameOwner(a: Wire, b: Wire): boolean { return validOwner(a) && validOwner(b) && a.tenant_id === b.tenant_id && a.sub === b.sub; }
export function validPlatform(platform: unknown): boolean { return platform === 'x' || platform === 'tiktok' || platform === 'instagram'; }
export function identityKey(platform: string, providerID: string): string { return `identity:${JSON.stringify([platform, providerID])}`; }

export class NativeDatabase {
  now = 0;
  private envelope: NativeEnvelope | null = null;
  private checksum: string = SCHEMA_CHECKSUM;
  private readonly clock: () => number;
  private readonly tokenFactory: () => string;
  private readonly assertMutationAllowed?: (operation?: NativeEnvelope | HeldSessionPurpose) => void;
  readonly pendingTargetsPerOwner: number;
  constructor(readonly storage: NativeStorage, options: {clock?: () => number; randomToken?: () => string; pendingTargetsPerOwner?: number; assertMutationAllowed?: (operation?: NativeEnvelope | HeldSessionPurpose) => void} = {}) {
    this.clock = options.clock ?? Date.now;
    this.tokenFactory = options.randomToken ?? (() => Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2, '0')).join(''));
    this.pendingTargetsPerOwner = options.pendingTargetsPerOwner ?? 1000;
    this.assertMutationAllowed = options.assertMutationAllowed;
  }
  randomToken(): string { return this.tokenFactory(); }
  rows<T = Wire>(query: string, ...bindings: any[]): T[] {
    const cursor = this.storage.sql.exec(query, ...bindings);
    return ('toArray' in cursor ? cursor.toArray() : Array.from(cursor)) as T[];
  }
  one<T = Wire>(query: string, ...bindings: any[]): T | undefined { return this.rows<T>(query, ...bindings)[0]; }
  iso(ms = this.now): string { return new Date(ms).toISOString(); }
  millis(value: unknown): number | null {
    if (value == null || value === '' || (typeof value === 'string' && value.startsWith('0001-01-01T'))) return null;
    if (typeof value !== 'string') throw new NativeError('conflict');
    const ms = Date.parse(value);
    if (!Number.isSafeInteger(ms)) throw new NativeError('conflict');
    return ms;
  }
  async migrate(confirmedStopped: boolean, engineeringDrafts = false): Promise<{version: number; name: string; checksum: string}> {
    if (confirmedStopped !== true) throw new NativeError('conflict', 'container_not_stopped');
    if (await sha256(SCHEMA) !== SCHEMA_CHECKSUM || await sha256(DRAFT_SCHEMA) !== DRAFT_CHECKSUM) throw new NativeError('conflict', 'migration_manifest_mismatch');
    return this.storage.transactionSync(() => {
      this.assertMutationAllowed?.();
      this.now = this.clock();
      const existing = this.rows<{name: string}>('SELECT name FROM sqlite_master WHERE type=\'table\' AND name LIKE \'ns_%\'');
      if (existing.length === 0) {
        // No implicit repair: any partial or conflicting native schema is an error.
        this.rows(SCHEMA);
        this.rows('INSERT INTO ns_schema(version,name,checksum,applied_at) VALUES (1,?,?,?)', MIGRATION_NAME, this.checksum, this.now);
      }
      this.checkReady();
      if(engineeringDrafts && !this.one('SELECT 1 FROM ns_schema WHERE version=2')) {
        this.rows(DRAFT_SCHEMA);
        this.rows('INSERT INTO ns_schema(version,name,checksum,applied_at) VALUES (2,?,?,?)', DRAFT_MIGRATION_NAME, DRAFT_CHECKSUM, this.now);
        this.checkReady();
      }
      if(this.one('SELECT 1 FROM ns_schema WHERE version=2')) return {version:2,name:DRAFT_MIGRATION_NAME,checksum:DRAFT_CHECKSUM};
      return {version: 1, name: MIGRATION_NAME, checksum: this.checksum!};
    });
  }
  async ping(): Promise<null> { this.checkReady(); return null; }
  checkSchema(): null { this.checkReady(); return null; }
  queueSnapshot(): NativeQueueSnapshot {
    return this.storage.transactionSync(() => {
      this.checkReady();
      const counts: NativeQueueSnapshot['counts'] = {queued: 0, retrying: 0, processing: 0, running: 0, published: 0, failed: 0, needs_attention: 0, cancelled: 0};
      let total = 0;
      for (const row of this.rows<{status: keyof typeof counts; total: number}>('SELECT status,count(*) AS total FROM ns_targets GROUP BY status')) {
        if (!Object.hasOwn(counts, row.status) || !Number.isSafeInteger(row.total) || row.total < 0) throw new NativeError('conflict', 'invalid_queue_count');
        counts[row.status] = row.total; total += row.total;
      }
      if (!Number.isSafeInteger(total)) throw new NativeError('conflict', 'invalid_queue_count');
      return {complete: true, database_time: this.iso(this.clock()), total_targets: total,
        automatic_targets: counts.queued + counts.retrying + counts.processing + counts.running, counts};
    });
  }
  private checkReady(): void {
    try {
      const versions = this.rows<{version: number; name: string; checksum: string}>('SELECT version,name,checksum FROM ns_schema ORDER BY version');
      if (![1,2].includes(versions.length) || versions[0].version !== 1 || versions[0].name !== MIGRATION_NAME || versions[0].checksum !== this.checksum || (versions.length===2 && (versions[1].version!==2 || versions[1].name!==DRAFT_MIGRATION_NAME || versions[1].checksum!==DRAFT_CHECKSUM))) throw new NativeError('conflict', 'schema_mismatch');
      const installedSchema=SCHEMA+(versions.length===2?DRAFT_SCHEMA:'');
      const expectedTables = [...installedSchema.matchAll(/CREATE TABLE (ns_\w+)\(/g)].map(m => m[1]).sort();
      const actualTables = this.rows<{name: string}>('SELECT name FROM sqlite_master WHERE type=\'table\' AND name LIKE \'ns_%\' ORDER BY name').map(r => r.name);
      if (JSON.stringify(expectedTables) !== JSON.stringify(actualTables)) throw new NativeError('conflict', 'schema_mismatch');
      const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
      for (const definition of installedSchema.split(';').map(s => s.trim()).filter(s => /^CREATE (TABLE|INDEX) /.test(s))) {
        const name = /^CREATE (?:TABLE|INDEX) (ns_\w+)/.exec(definition)![1];
        const relation = this.one<{sql: string}>('SELECT sql FROM sqlite_master WHERE name=?', name);
        if (!relation || normalize(relation.sql) !== normalize(definition)) throw new NativeError('conflict', 'schema_mismatch');
      }
    } catch (error) { if (error instanceof NativeError) throw error; throw new NativeError('conflict', 'schema_not_ready'); }
  }
  currentSession(): string | null { return this.one<{value: string}>('SELECT value FROM ns_meta WHERE key=\'current_session\'')?.value ?? null; }
  beginSession(confirmedStopped: boolean, purpose?: HeldSessionPurpose): string {
    if (confirmedStopped !== true) throw new NativeError('conflict', 'container_not_stopped');
    return this.storage.transactionSync(() => {
      this.assertMutationAllowed?.(purpose);
      this.checkReady();
      const session = this.randomToken();
      this.rows('DELETE FROM ns_locks');
      this.rows('INSERT INTO ns_meta(key,value) VALUES (\'current_session\',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', session);
      return session;
    });
  }
  invalidateSession(confirmedStopped: boolean): void {
    if (confirmedStopped !== true) throw new NativeError('conflict', 'container_not_stopped');
    if (!this.one('SELECT name FROM sqlite_master WHERE name=\'ns_schema\'')) return;
    this.storage.transactionSync(() => { this.checkReady(); this.rows('DELETE FROM ns_locks'); this.rows('DELETE FROM ns_meta WHERE key=\'current_session\''); });
  }
  quarantineRestore(confirmedStopped: boolean): {accounts: number; targets: number} {
    if (confirmedStopped !== true) throw new NativeError('conflict', 'container_not_stopped');
    return this.storage.transactionSync(() => {
      this.assertMutationAllowed?.();
      this.checkReady(); this.now = this.clock();
      let accounts = 0, targets = 0;
      for (const row of this.rows<{body: string}>('SELECT body FROM ns_accounts WHERE status=\'active\'')) {
        const account = JSON.parse(row.body);
        account.status = 'reauth_required'; account.token_version++; account.token_refresh_version = 0;
        account.token_refresh_started_at = null; account.updated_at = this.iso(); this.putAccount(account);
        this.event('', '', account.id, 'account.restore_quarantined', 'Restored credentials require a new browser authorization before use.'); accounts++;
      }
      const posts = new Set<string>();
      for (const row of this.rows<{body: string}>('SELECT body FROM ns_targets WHERE status<>\'published\'')) {
        const target = JSON.parse(row.body);
        target.status = 'needs_attention'; target.lease_token = ''; target.lease_until = null;
        target.last_error = 'restore_reconciliation_required: verify the provider result before resuming or retrying';
        this.putTarget(target); this.event(target.post_id, target.id, target.account_id, 'target.restore_quarantined', 'Backup restore: check the provider result before another publication attempt.'); posts.add(target.post_id); targets++;
      }
      for (const id of posts) this.refreshPost(id);
      this.rows('DELETE FROM ns_locks'); this.rows('DELETE FROM ns_meta WHERE key=\'current_session\'');
      return {accounts, targets};
    });
  }
  async process(envelope: NativeEnvelope, handlers: NativeHandlers): Promise<NativeResponse> {
    try {
      validateJSON(envelope);
      if (!envelope || envelope.v !== 1 || !/^[0-9a-f]{32}$/.test(envelope.request_id) || !Number.isSafeInteger(envelope.issued_at_ms) || typeof envelope.session !== 'string' || !envelope.session || typeof envelope.op !== 'string' || !Array.isArray(envelope.args) || !Array.isArray(envelope.fences) || envelope.fences.length > 32) throw new NativeError('conflict');
      const encoded = canonical(envelope);
      if (encoder.encode(encoded).byteLength > MAX_RPC_BYTES) throw new NativeError('conflict', 'request_too_large');
      const hash = await sha256(encoded);
      return this.storage.transactionSync(() => {
        this.assertMutationAllowed?.(envelope);
        this.now = this.clock(); this.checkReady();
        if (envelope.issued_at_ms < this.now - REQUEST_MAX_AGE_MS || envelope.issued_at_ms > this.now + FUTURE_SKEW_MS) throw new NativeError('conflict', 'request_expired');
        if (this.currentSession() !== envelope.session) throw new NativeError('lease_lost');
        this.envelope = envelope;
        try {
          for (const fence of envelope.fences) { if (!fence || typeof fence !== 'object') throw new NativeError('lease_lost'); this.checkFence(fence.key, fence.token); }
          const cacheable = RECEIPT_OPERATIONS.has(envelope.op);
          const receipt = this.one<{request_hash: string; response: string}>('SELECT request_hash,response FROM ns_receipts WHERE request_id=?', envelope.request_id);
          if (receipt) {
            if (receipt.request_hash !== hash) throw new NativeError('conflict', 'request_id_reused');
            if (!cacheable || receipt.response === 'null') throw new NativeError(envelope.op === 'ConsumeOAuthState' ? 'oauth_state' : 'conflict', envelope.op === 'ConsumeOAuthState' ? undefined : 'replay_not_available');
            const response = JSON.parse(receipt.response) as NativeResponse;
            this.checkReplay(envelope, response);
            return response;
          }
          let response: NativeResponse;
          try {
            const handler = Object.hasOwn(handlers, envelope.op) ? handlers[envelope.op] : undefined;
            if (!handler) throw new NativeError('conflict', 'unknown_operation');
            const result = handler(this, envelope.args);
            if (result && typeof (result as any).then === 'function') throw new NativeError('conflict', 'async_transaction');
            response = {ok: true, result: result ?? null};
          } catch (error) {
            // PG claimOnce commits safe recovery even when no runnable target remains.
            if (!(error instanceof NativeError) || !error.commit || envelope.op !== 'Claim' || error.code !== 'no_work') throw error;
            response = this.failure(error);
          }
          const responseJSON = JSON.stringify(response);
          if (encoder.encode(responseJSON).byteLength > MAX_RESPONSE_BYTES) throw new NativeError('conflict', 'response_too_large');
          this.rows('INSERT INTO ns_receipts(request_id,request_hash,created_at,response) VALUES (?,?,?,?)', envelope.request_id, hash, this.now, cacheable ? responseJSON : 'null');
          return response;
        } finally { this.envelope = null; }
      });
    } catch (error) { if (error instanceof NativeError) return this.failure(error); throw error; }
  }
  private failure(error: NativeError): NativeResponse { return {ok: false, error: error.code, ...(error.reason ? {reason: error.reason} : {}), ...(error.retryAfterNs !== undefined ? {retry_after_ns: error.retryAfterNs} : {})}; }
  private checkReplay(envelope: NativeEnvelope, response: NativeResponse): void {
    if (!response.ok) return;
    const result = response.result as any;
    if (envelope.op === 'AcquireIdentityGuard') this.checkFence(result.key, result.token);
    if (envelope.op === 'AdmitRequest' || envelope.op === 'AdmitProviderOperation') {
      const lease = this.one<{expires_at: number}>('SELECT expires_at FROM ns_admissions WHERE token=?', result.Token);
      if (!lease || lease.expires_at <= this.now) throw new NativeError('lease_lost');
    }
    if (['Claim', 'Heartbeat', 'SaveProgress'].includes(envelope.op)) {
      const id = envelope.op === 'Claim' ? result.id : envelope.args[0];
      const token = envelope.op === 'Claim' ? result.lease_token : envelope.args[1];
      const row = this.one<{status: string; lease_until: number | null; body: string}>('SELECT status,lease_until,body FROM ns_targets WHERE id=?', id);
      if (!row || row.status !== 'running' || row.lease_until === null || row.lease_until <= this.now || JSON.parse(row.body).lease_token !== token) throw new NativeError('lease_lost');
    }
  }
  private checkFence(key: string, token: string): void {
    if (typeof key !== 'string' || typeof token !== 'string' || !key || !token) throw new NativeError('lease_lost');
    const row = this.one<{token: string; session: string}>('SELECT token,session FROM ns_locks WHERE key=?', key);
    if (!row || row.token !== token || row.session !== this.envelope?.session) throw new NativeError('lease_lost');
  }
  requireIdentityGuard(platform: string, providerID: string): void {
    const key = identityKey(platform, providerID);
    const fence = this.envelope?.fences.find(f => f.key === key);
    if (!fence) throw new NativeError('lease_lost');
    this.checkFence(key, fence.token);
  }
  session(): string { if (!this.envelope) throw new NativeError('lease_lost'); return this.envelope.session; }
  account(id: string): Account { const row = this.one<{body: string}>('SELECT body FROM ns_accounts WHERE id=?', id); if (!row) throw new NativeError('not_found'); return JSON.parse(row.body); }
  ownedAccount(owner: Wire, id: string): Account { const account = this.account(id); if (!sameOwner(owner, account.owner)) throw new NativeError('not_found'); return account; }
  putAccount(account: Account): void {
    if (!account.id || !validOwner(account.owner) || !validPlatform(account.platform) || !account.identity?.id || !['active','reauth_required','disconnected'].includes(account.status) || !Number.isSafeInteger(account.token_version) || account.token_version < 1 || (account.status === 'active' && !account.encrypted_token) || (account.status === 'disconnected' && account.encrypted_token)) throw new NativeError('conflict');
    const previous = this.one<{owner_tenant: string; owner_subject: string; platform: string; provider_id: string}>('SELECT owner_tenant,owner_subject,platform,provider_id FROM ns_accounts WHERE id=?', account.id);
    if (previous && (previous.owner_tenant !== account.owner.tenant_id || previous.owner_subject !== account.owner.sub || previous.platform !== account.platform || previous.provider_id !== account.identity.id)) throw new NativeError('conflict');
    const canonicalAccount = this.one<{id: string}>('SELECT id FROM ns_accounts WHERE platform=? AND provider_id=?', account.platform, account.identity.id);
    if (canonicalAccount && canonicalAccount.id !== account.id) throw new NativeError('conflict');
    this.rows('INSERT INTO ns_accounts(id,owner_tenant,owner_subject,platform,provider_id,status,token_expires_at,body) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,token_expires_at=excluded.token_expires_at,body=excluded.body', account.id, account.owner.tenant_id, account.owner.sub, account.platform, account.identity.id, account.status, this.millis(account.token_expires_at), JSON.stringify(account));
  }
  post(id: string): Post { const row = this.one<{body: string}>('SELECT body FROM ns_posts WHERE id=?', id); if (!row) throw new NativeError('not_found'); return {...JSON.parse(row.body), targets: this.targets(id)}; }
  ownedPost(owner: Wire, id: string): Post { const post = this.post(id); if (!sameOwner(owner, post.owner)) throw new NativeError('not_found'); return post; }
  putPost(post: Post, key?: string, hash?: string): void {
    const existing = this.one<{owner_tenant: string; owner_subject: string; idem_key: string; request_hash: string}>('SELECT owner_tenant,owner_subject,idem_key,request_hash FROM ns_posts WHERE id=?', post.id);
    key ??= existing?.idem_key; hash ??= existing?.request_hash;
    if (!post.id || !validOwner(post.owner) || !key || !hash || !Number.isSafeInteger(post.version) || post.version < 1 || this.millis(post.publish_at) === null || this.millis(post.created_at) === null || (existing && (existing.owner_tenant !== post.owner.tenant_id || existing.owner_subject !== post.owner.sub || existing.idem_key !== key || existing.request_hash !== hash))) throw new NativeError('conflict');
    const body = {...post}; delete body.targets;
    this.rows('INSERT INTO ns_posts(id,owner_tenant,owner_subject,publish_at,created_at,idem_key,request_hash,body) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET publish_at=excluded.publish_at,body=excluded.body', post.id, post.owner.tenant_id, post.owner.sub, this.millis(post.publish_at), this.millis(post.created_at), key, hash, JSON.stringify(body));
  }
  target(id: string): Target { const row = this.one<{body: string}>('SELECT body FROM ns_targets WHERE id=?', id); if (!row) throw new NativeError('not_found'); return JSON.parse(row.body); }
  putTarget(target: Target): void {
    const post = this.post(target.post_id), account = this.account(target.account_id);
    const previous = this.one<{post_id: string; account_id: string; platform: string; position: number}>('SELECT post_id,account_id,platform,position FROM ns_targets WHERE id=?', target.id);
    const position = target.position ?? previous?.position ?? this.one<{n: number}>('SELECT count(*) AS n FROM ns_targets WHERE post_id=?', target.post_id)!.n;
    const lease = this.millis(target.lease_until);
    if (!target.id || !sameOwner(post.owner, account.owner) || target.platform !== account.platform || !Number.isSafeInteger(position) || position < 0 || this.millis(target.next_attempt_at) === null || (previous && (previous.post_id !== target.post_id || previous.account_id !== target.account_id || previous.platform !== target.platform || previous.position !== position)) || (target.status === 'running' ? (!target.lease_token || lease === null) : (!!target.lease_token || lease !== null)) || (target.status === 'published' && !target.remote_id?.trim()) || (target.progress?.unsafe && !['running','needs_attention'].includes(target.status))) throw new NativeError('conflict');
    target = {...target, position};
    this.rows('INSERT INTO ns_targets(id,post_id,account_id,platform,status,next_at,lease_until,processing_at,position,body) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,next_at=excluded.next_at,lease_until=excluded.lease_until,processing_at=excluded.processing_at,body=excluded.body', target.id, target.post_id, target.account_id, target.platform, target.status, this.millis(target.next_attempt_at), lease, this.millis(target.processing_started_at), position, JSON.stringify(target));
  }
  targets(postID: string): Target[] { return this.rows<{body: string}>('SELECT body FROM ns_targets WHERE post_id=? ORDER BY position,id', postID).map(r => JSON.parse(r.body)); }
  event(postID: string, targetID: string, accountID: string, kind: string, detail = ''): void {
    if (!kind || (!postID && !accountID) || (targetID && !postID)) throw new NativeError('conflict');
    if (targetID && this.target(targetID).post_id !== postID) throw new NativeError('conflict');
    this.rows('INSERT INTO ns_events(post_id,target_id,account_id,kind,detail,created_at) VALUES (?,?,?,?,?,?)', postID || null, targetID || null, accountID || null, kind, detail, this.now);
  }
  refreshPost(postID: string): void {
    const post = this.post(postID), targets = post.targets as Target[];
    const counts: Record<string, number> = {};
    for (const target of targets) counts[target.status] = (counts[target.status] ?? 0) + 1;
    post.status = targets.length === 0 ? 'queued' : counts.published === targets.length ? 'published' : counts.cancelled === targets.length ? 'cancelled' : counts.needs_attention ? 'needs_attention' : (counts.running || counts.processing) ? 'publishing' : (counts.queued || counts.retrying) ? counts.published ? 'partially_published' : 'queued' : counts.published ? 'partially_published' : 'failed';
    post.version++; this.putPost(post);
  }
  queueCapacity(owner: Wire, additional: number): void {
    const limit = this.pendingTargetsPerOwner;
    if (!validOwner(owner) || !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(additional) || additional < 1) throw new NativeError('conflict');
    const pending = this.one<{n: number}>('SELECT count(*) AS n FROM ns_targets t JOIN ns_posts p ON p.id=t.post_id WHERE p.owner_tenant=? AND p.owner_subject=? AND t.status IN (\'queued\',\'running\',\'processing\',\'retrying\')', owner.tenant_id, owner.sub)!.n;
    if (pending > limit - additional) throw new NativeError('admission', 'queue_capacity', 60_000_000_000);
  }
}
