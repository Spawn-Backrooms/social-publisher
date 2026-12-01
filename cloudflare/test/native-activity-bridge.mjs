// Offline integration fixture. Never deploy or bind to a non-loopback address.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { NativeDatabase, MAX_RPC_BYTES } from '../src/native/database.ts';
import { nativeOperations } from '../src/native/operations.ts';
import { accountHandlers } from '../src/native/accounts.ts';
import { engineeringDraftHandlers } from '../src/native/engineering-drafts.ts';
import { backroomActivityHandlers } from '../src/native/backroom-activity.ts';
import { jobHandlers, backroomActivityClaimHandlers } from '../src/native/jobs.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'publisher-activity-bridge-'));
const handlers = {...nativeOperations, ...accountHandlers, ...engineeringDraftHandlers,
  ...backroomActivityHandlers, ...jobHandlers, ...backroomActivityClaimHandlers};
let sqlite, db, session, lose = null, restarts = 0;
function open() {
  sqlite?.close();
  sqlite = new DatabaseSync(join(temp, 'native.sqlite'));
  sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  db = new NativeDatabase({
    sql: {exec(query, ...bindings) {
      if (!bindings.length && /^\s*CREATE TABLE/i.test(query)) { sqlite.exec(query); return []; }
      const st = sqlite.prepare(query);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) return st.all(...bindings);
      st.run(...bindings); return [];
    }},
    transactionSync(fn) {
      sqlite.exec('BEGIN IMMEDIATE');
      try { const value = fn(); sqlite.exec('COMMIT'); return value; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  });
}
const send = (res, status, value) => {
  res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'});
  res.end(JSON.stringify(value));
};
const snapshot = () => ({
  drafts: db.one('SELECT count(*) n FROM ns_engineering_drafts').n,
  posts: db.one('SELECT count(*) n FROM ns_posts').n,
  targets: db.queueSnapshot().counts,
  restarts,
});
async function read(request) {
  const chunks=[]; let total=0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_RPC_BYTES) throw Error('fixture request limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const server = createServer(async (req,res) => {
  try {
    if (req.method !== 'POST') return send(res,405,{ok:false});
    if (req.url === '/v1') {
      const env = await read(req);
      if (env.session !== session) return send(res,403,{ok:false});
      const result = await db.process(env, handlers);
      if (result.ok && env.op === lose) {
        lose = null;
        res.destroy(); // Deliberately discard the committed reply.
        return;
      }
      return send(res,200,result);
    }
    if (req.headers['x-fixture-session'] !== session) return send(res,403,{ok:false});
    if (req.url === '/fixture/drop-draft') {
      assert.equal(lose,null); lose='SaveBackroomActivityDraft';
    } else if (req.url === '/fixture/drop-post') {
      assert.equal(lose,null); lose='CreatePost';
    } else if (req.url === '/fixture/reopen') {
      open(); db.checkSchema(); assert.equal(db.currentSession(),session); restarts++;
    } else if (req.url !== '/fixture/snapshot') return send(res,404,{ok:false});
    send(res,200,snapshot());
  } catch (error) {
    // Local fixture failures, never a successful synthetic response.
    console.error('native fixture:', error instanceof Error ? error.message : 'unknown');
    if (!res.headersSent) send(res,500,{ok:false});
    else res.destroy();
  }
});
try {
  open();
  assert.equal((await db.migrate(true,true)).version,2);
  session=db.beginSession(true);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const address=server.address();
  assert(address && typeof address==='object' && address.address==='127.0.0.1');
  // No network downloads or toolchain installation. Install pinned dependencies
  // explicitly before running this fixture. The only transport is loopback.
  const heldOnly = process.env.SPAWN_LOCAL_CREATOR_DRAFT_JSON !== undefined;
  if (heldOnly) {
    assert(process.env.SPAWN_LOCAL_CREATOR_DRAFT_JSON);
    assert(process.env.SPAWN_LOCAL_CREATOR_SELECTION_JSON);
    assert(process.env.SPAWN_LOCAL_SOURCE_SHA256);
  } else {
    assert.equal(process.env.SPAWN_LOCAL_CREATOR_SELECTION_JSON, undefined);
  }
  const digest=process.env.SPAWN_LOCAL_SOURCE_SHA256;
  if (digest !== undefined) assert(/^sha256:[a-f0-9]{64}$/.test(digest));
  const env={...process.env,GOTOOLCHAIN:'local',GOPROXY:'off',GOSUMDB:'off',
    SPAWN_LOCAL_PUBLISHER_RPC:'http://127.0.0.1:'+address.port,
    SPAWN_LOCAL_PUBLISHER_SESSION:session};
  const child=spawn('go',['test','./cmd/publisher','-run','^TestLocalNativeActivitySender$','-count=1','-v','-timeout=90s'],
    {cwd:root,env,stdio:'inherit',shell:false});
  const result=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
  assert.equal(result.code,0,'native Go integration must pass');
  const final=snapshot();
  assert.equal(final.drafts,heldOnly ? 1 : 2);
  assert.equal(final.posts,heldOnly ? 0 : 2);
  assert.equal(final.targets.cancelled,heldOnly ? 0 : 1);
  assert.equal(final.targets.needs_attention,heldOnly ? 0 : 1);
  assert.equal(final.targets.published,0);
  assert.equal(final.targets.queued+final.targets.retrying+final.targets.running+final.targets.processing,0);
  assert.equal(final.restarts,heldOnly ? 1 : 2);
  assert.equal(Object.values(final.targets).reduce((sum,n)=>sum+n,0),heldOnly ? 0 : 2);
  console.log(JSON.stringify({evidence_class:'local_go_api_worker_sqlite_fixture',...final,
    scenario:heldOnly ? 'exact_creator_held_projection' : 'synthetic_release_and_uncertain_send',
    provider:'injected X HTTP transport',external_provider_requests:0},null,2));
} finally {
  await new Promise(resolve=>server.close(()=>resolve()));
  sqlite?.close();
  rmSync(temp,{recursive:true,force:true});
}
