import { NativeDatabase, NativeError, type NativeHandlers } from './database.ts';

type Wire = Record<string, any>;
const zeroDate = '0001-01-01T00:00:00Z';
const platforms = new Set(['tiktok', 'x', 'instagram']);

function ownerValid(owner: Wire): boolean {
  return !!owner && typeof owner.tenant_id === 'string' && owner.tenant_id.length > 0
    && typeof owner.sub === 'string' && owner.sub.length > 0;
}
function sameOwner(a: Wire, b: Wire): boolean {
  return a?.tenant_id === b?.tenant_id && a?.sub === b?.sub;
}
function ciphertext(blob: unknown, required = true): boolean {
  // The bridge stores only the existing vault's opaque, standard-base64 bytes.
  return (!required && (blob === null || blob === '')) || (typeof blob === 'string'
    && blob.length > 0 && blob.length <= 1024 * 1024 && blob.length % 4 === 0
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(blob));
}
function versionValid(version: unknown): version is number {
  return Number.isSafeInteger(version) && (version as number) > 0 && (version as number) < Number.MAX_SAFE_INTEGER;
}
function advance(account: Wire, db: NativeDatabase): void {
  if (!versionValid(account.token_version)) throw new NativeError('conflict');
  account.token_version++;
  account.token_refresh_version = 0;
  account.token_refresh_started_at = zeroDate;
  account.updated_at = db.iso();
}
function accountForChange(db: NativeDatabase, id: string): Wire {
  let account: Wire;
  try { account = db.account(id); }
  catch (error) {
    if (error instanceof NativeError && error.code === 'not_found') throw new NativeError('conflict');
    throw error;
  }
  db.requireIdentityGuard(account.platform, account.identity.id);
  return account;
}
function pendingRefresh(account: Wire, version: number): void {
  if (!versionValid(version) || account.status !== 'active' || account.token_version !== version
    || account.token_refresh_version !== version) throw new NativeError('conflict');
}
function publicIdentity(identity: Wire): Wire {
  return { id: identity.id, username: identity.username ?? '', display_name: identity.display_name ?? '',
    ...(identity.account_type ? { account_type: identity.account_type } : {}) };
}
function stopTargets(db: NativeDatabase, accountID: string, disconnect: boolean): void {
  const eligible = new Set(disconnect ? ['queued', 'retrying', 'processing', 'running'] : ['queued', 'retrying', 'processing']);
  const reason = disconnect ? 'account disconnected; remote work may need reconciliation' : 'account requires reconnection';
  const posts = db.rows<{ post_id: string }>('SELECT DISTINCT post_id FROM ns_targets WHERE account_id=? ORDER BY post_id', accountID);
  for (const { post_id: postID } of posts) {
    let changed = false;
    for (const target of db.targets(postID)) {
      if (target.account_id !== accountID || !eligible.has(target.status)) continue;
      const progress = target.progress ?? {};
      const uncertain = target.status === 'processing' || !!progress.stage
        || (progress.data !== undefined && progress.data !== null) || progress.unsafe === true;
      target.status = uncertain ? 'needs_attention' : disconnect ? 'cancelled' : 'failed';
      target.last_error = reason;
      target.lease_token = '';
      target.lease_until = null;
      db.putTarget(target);
      db.event(postID, target.id, accountID, 'target.' + target.status, reason);
      changed = true;
    }
    if (changed) db.refreshPost(postID);
  }
}
function date(db: NativeDatabase, value: unknown): number | null {
  if (typeof value !== 'string') return null;
  return db.millis(value);
}

export const accountHandlers: NativeHandlers = {
  PutOAuthState(db, [input]) {
    const state = input as Wire;
    let expiry: number | null;
    try { expiry = date(db, state?.expires_at); }
    catch { throw new NativeError('oauth_state'); }
    if (!ownerValid(state?.owner) || !platforms.has(state?.platform) || typeof state.state_hash !== 'string'
      || !state.state_hash || typeof state.cookie_hash !== 'string' || !state.cookie_hash
      || expiry === null || expiry <= db.now || !ciphertext(state.encrypted_verifier, false)) throw new NativeError('oauth_state');
    db.rows('DELETE FROM ns_oauth WHERE state_hash IN (SELECT state_hash FROM ns_oauth WHERE expires_at<=? ORDER BY expires_at LIMIT 200)', db.now);
    if (db.one('SELECT state_hash FROM ns_oauth WHERE state_hash=?', state.state_hash)) throw new NativeError('conflict');
    const saved = { state_hash: state.state_hash, cookie_hash: state.cookie_hash, owner: { ...state.owner },
      platform: state.platform, encrypted_verifier: state.encrypted_verifier, issued_at: db.iso(), expires_at: db.iso(expiry) };
    db.rows('INSERT INTO ns_oauth(state_hash,cookie_hash,platform,expires_at,body) VALUES (?,?,?,?,?)',
      saved.state_hash, saved.cookie_hash, saved.platform, expiry, JSON.stringify(saved));
    return null;
  },
  ConsumeOAuthState(db, [hash, cookie, platform]) {
    const row = db.one<{ body: string }>('SELECT body FROM ns_oauth WHERE state_hash=? AND cookie_hash=? AND platform=? AND expires_at>?',
      hash, cookie, platform, db.now);
    if (!row) throw new NativeError('oauth_state');
    db.rows('DELETE FROM ns_oauth WHERE state_hash=?', hash);
    // Consumption and its replay receipt commit atomically in the bridge.
    return JSON.parse(row.body);
  },
  UpsertAccount(db, [input]) {
    const account = input as Wire;
    const authorization = date(db, account?.authorization_started_at);
    if (!account || typeof account.id !== 'string' || !account.id || !ownerValid(account.owner)
      || !platforms.has(account.platform) || typeof account.identity?.id !== 'string' || !account.identity.id
      || !ciphertext(account.encrypted_token) || authorization === null) throw new NativeError('conflict');
    db.requireIdentityGuard(account.platform, account.identity.id);
    const row = db.one<{ body: string }>('SELECT body FROM ns_accounts WHERE platform=? AND provider_id=?', account.platform, account.identity.id);
    const previous: Wire | undefined = row ? JSON.parse(row.body) : undefined;
    if (previous && (!sameOwner(previous.owner, account.owner)
      || ((date(db, previous.disconnected_at) ?? -Infinity) >= authorization))) throw new NativeError('conflict');
    if (!previous && db.one('SELECT id FROM ns_accounts WHERE id=?', account.id)) throw new NativeError('conflict');
    const expiry = date(db, account.token_expires_at);
    const saved: Wire = {
      id: previous?.id ?? account.id, owner: { tenant_id: account.owner.tenant_id, sub: account.owner.sub },
      platform: account.platform, identity: publicIdentity(account.identity), status: 'active',
      encrypted_token: account.encrypted_token, token_version: previous?.token_version ?? 1,
      token_refresh_version: 0, token_refresh_started_at: zeroDate,
      token_expires_at: expiry === null ? zeroDate : db.iso(expiry), authorization_started_at: db.iso(authorization),
      created_at: previous?.created_at ?? db.iso(), updated_at: db.iso(),
      disconnected_at: previous?.disconnected_at ?? null,
    };
    if (previous) advance(saved, db);
    db.putAccount(saved);
    db.event('', '', saved.id, previous ? 'account.reconnected' : 'account.connected');
    return saved;
  },
  GetAccount(db, [owner, id]) { return db.ownedAccount(owner, id); },
  GetWorkerAccount(db, [id]) { return db.account(id); },
  ListAccounts(db, [owner]) {
    if (!ownerValid(owner)) return [];
    return db.rows<{ body: string }>('SELECT body FROM ns_accounts WHERE owner_tenant=? AND owner_subject=? ORDER BY json_extract(body,\'$.created_at\'),id',
      owner.tenant_id, owner.sub).map(row => JSON.parse(row.body));
  },
  BeginTokenRefresh(db, [id, version]) {
    const account = accountForChange(db, id);
    if (!versionValid(version) || account.status !== 'active' || account.token_version !== version
      || account.token_refresh_version !== 0) throw new NativeError('conflict');
    account.token_refresh_version = version;
    account.token_refresh_started_at = db.iso();
    account.updated_at = db.iso();
    db.putAccount(account);
    return null;
  },
  ClearTokenRefresh(db, [id, version]) {
    const account = accountForChange(db, id);
    pendingRefresh(account, version);
    advance(account, db);
    db.putAccount(account);
    return null;
  },
  SaveToken(db, [id, version, blob, expiresAt]) {
    const account = accountForChange(db, id);
    pendingRefresh(account, version);
    if (!ciphertext(blob)) throw new NativeError('conflict');
    const expiry = date(db, expiresAt);
    account.encrypted_token = blob;
    account.token_expires_at = expiry === null ? zeroDate : db.iso(expiry);
    advance(account, db);
    db.putAccount(account);
    db.event('', '', id, 'account.token_refreshed');
    return null;
  },
  ListRefreshCandidates(db, [platform, before, requested]) {
    const cutoff = date(db, before);
    const limit = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 1000) : 100;
    return db.rows<{ body: string }>(`SELECT body FROM ns_accounts WHERE platform=? AND status='active'
      AND json_extract(body,'$.encrypted_token') IS NOT NULL AND json_extract(body,'$.encrypted_token')<>''
      AND (json_extract(body,'$.token_refresh_version')>0 OR token_expires_at<=?)
      ORDER BY CASE WHEN json_extract(body,'$.token_refresh_version')>0 THEN 0 ELSE 1 END,
        json_extract(body,'$.token_refresh_started_at'),token_expires_at NULLS LAST,id LIMIT ?`, platform, cutoff ?? -62135596800000, limit)
      .map(row => JSON.parse(row.body));
  },
  MarkReauth(db, [id, version]) {
    const account = accountForChange(db, id);
    if (!versionValid(version) || account.token_version !== version || account.status !== 'active') throw new NativeError('conflict');
    account.status = 'reauth_required';
    advance(account, db);
    db.putAccount(account);
    stopTargets(db, id, false);
    db.event('', '', id, 'account.reauth_required', 'reconnect required');
    return null;
  },
  Disconnect(db, [owner, id]) {
    const previous = db.ownedAccount(owner, id);
    db.requireIdentityGuard(previous.platform, previous.identity.id);
    const account = structuredClone(previous);
    account.status = 'disconnected';
    account.encrypted_token = null;
    account.token_expires_at = zeroDate;
    account.disconnected_at = db.iso();
    advance(account, db);
    db.putAccount(account);
    stopTargets(db, id, true);
    db.event('', '', id, 'account.disconnected', 'credentials erased; pending deliveries stopped');
    // Only the protected Go caller receives old ciphertext for best-effort revocation.
    return previous;
  },
};
