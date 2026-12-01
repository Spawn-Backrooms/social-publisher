import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { NativeDatabase } from '../src/native/database.ts';
import { engineeringDraftHandlers } from '../src/native/engineering-drafts.ts';
import { backroomActivityHandlers } from '../src/native/backroom-activity.ts';
import { jobHandlers, backroomActivityClaimHandlers } from '../src/native/jobs.ts';

const sha = s => createHash('sha256').update(s).digest('hex');
const digest = s => 'sha256:' + sha(s);
const owner = {tenant_id:'fixture-project', sub:'fixture-owner'};
const account = {id:'fixture-account', owner, platform:'x', identity:{id:'42',username:'spawnbackrooms'},status:'active',token_version:1,encrypted_token:'synthetic-not-a-credential'};
const schema = 'spawn.backroom-activity.v1';
function activity(label='original') {
  const input = {schema,event_id:'',work_ref:digest('fixture-work-'+label),source_sha256:digest('fixture-reviewed-output-'+label),account_ref:account.id,kind:'result_verified',room:'Fixture Creator',summary:'Synthetic local output reviewed',detail:'Held only',url:'https://spawnbackrooms.com/fixture'};
  input.event_id = digest([input.schema,input.work_ref,input.source_sha256,input.kind,input.account_ref].join('\n'));
  const text = input.room+': '+input.summary+'\n\n'+input.detail+'\n\n'+input.url;
  return {state:'held_draft',input,text,text_sha256:digest(text)};
}
function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'publisher-native-'));
  let sqlite, db, sequence=0, now=1_800_000_000_000;
  let session;
  const handlers={...engineeringDraftHandlers,...backroomActivityHandlers,...jobHandlers};
  function open() {
    sqlite?.close();
    sqlite=new DatabaseSync(join(directory,'publisher.sqlite'));
    sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
    const storage={
      sql:{exec(query,...bindings) {
        if (!bindings.length && /^\s*CREATE TABLE/i.test(query)) {sqlite.exec(query);return [];}
        const st=sqlite.prepare(query);
        if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) return st.all(...bindings);
        st.run(...bindings);return [];
      }},
      transactionSync(callback) {
        sqlite.exec('BEGIN IMMEDIATE');
        try {const out=callback();sqlite.exec('COMMIT');return out;}
        catch (error) {sqlite.exec('ROLLBACK');throw error;}
      }
    };
    db=new NativeDatabase(storage,{clock:()=>now});
  }
  open();
  t.after(()=>{sqlite?.close();rmSync(directory,{recursive:true,force:true});});
  const envelope=(op,args)=>({v:1,request_id:(++sequence).toString(16).padStart(32,'0'),issued_at_ms:now,session,op,args,fences:[]});
  const process=(e,claimActivity=false)=>db.process(e,claimActivity?{...handlers,...backroomActivityClaimHandlers}:handlers);
  const invoke=(op,args,claimActivity=false)=>process(envelope(op,args),claimActivity);
  const expectOk=async(op,args,claimActivity=false)=>{const response=await invoke(op,args,claimActivity);assert.equal(response.ok,true,JSON.stringify(response));return response.result;};
  const init=async(v2=true)=>{assert.equal((await db.migrate(true,v2)).version,v2?2:1);session=db.beginSession(true);db.storage.transactionSync(()=>db.putAccount(account));};
  return {init,open,process,invoke,expectOk,envelope,advance:ms=>{now+=ms;},get db(){return db},get now(){return now}};
}
test('v1 migration, lost intake reply, restart and changed original leave one held activity and zero delivery targets',async t=>{
  const f=fixture(t);await f.init(false);const d=activity();
  assert.equal((await f.invoke('SaveBackroomActivityDraft',[owner,d])).error,'admission_unavailable');
  assert.equal((await f.db.migrate(true,true)).version,2);
  const request=f.envelope('SaveBackroomActivityDraft',[owner,d]);
  const committed=await f.process(request);assert.equal(committed.ok,true);
  f.open(); // Simulate losing the successful transport response.
  assert.deepEqual(await f.process(request),committed);
  assert.deepEqual(await f.expectOk('GetBackroomActivityDraft',[owner,d.input.event_id]),d);
  assert.equal((await f.invoke('SaveBackroomActivityDraft',[owner,{...d,text:'changed'}])).ok,false);
  assert.equal((await f.invoke('GetBackroomActivityDraft',[{...owner,sub:'other'},d.input.event_id])).ok,false);
  assert.equal(f.db.one('SELECT count(*) AS n FROM ns_engineering_drafts').n,1);
  assert.equal(f.db.queueSnapshot().total_targets,0);
  assert.equal((await f.invoke('Claim',[60_000_000_000],true)).error,'no_work');
});
function queued(d,now,label,policy=digest('fixture-policy')) {
  const requestHash=sha('fixture-exact-admission-'+label);
  const id='post_'+label;
  const input={id,owner,publish_at:new Date(now).toISOString(),targets:[{id:'target_'+label,account_id:account.id,platform:'x',content:{text:d.text,publish_before:new Date(now+600_000).toISOString()},backroom_activity:{work_ref:d.input.work_ref,parent_event_id:null,permit:{event_id:d.input.event_id,account_ref:account.id,policy_sha256:policy,admission_sha256:'sha256:'+requestHash}}}]};
  return {input,key:'lifecycle.'+d.input.event_id.slice(7),requestHash};
}
test('queue admission must bind the original held draft; ordinary dispatcher cannot claim it; cancellation is durable',async t=>{
  const f=fixture(t);await f.init();const d=activity('cancel');
  const q=queued(d,f.now,'cancel');
  assert.equal((await f.invoke('CreatePost',[q.input,q.key,q.requestHash])).ok,false);
  await f.expectOk('SaveBackroomActivityDraft',[owner,d]);
  const wrong=structuredClone(q.input);wrong.targets[0].content.text+=' changed';
  assert.equal((await f.invoke('CreatePost',[wrong,q.key,q.requestHash])).ok,false);
  assert.equal(f.db.queueSnapshot().total_targets,0);
  // This is a simulated trusted queue caller. The private producer must
  // establish live release permission before using this operation.
  const request=f.envelope('CreatePost',[q.input,q.key,q.requestHash]);
  const committed=await f.process(request);assert.equal(committed.ok,true);
  f.open();assert.deepEqual(await f.process(request),committed);
  assert.equal((await f.invoke('Claim',[60_000_000_000])).error,'no_work');
  const cancelled=await f.expectOk('CancelPost',[owner,q.input.id]);
  assert.equal(cancelled.targets[0].status,'cancelled');
  f.open();assert.equal((await f.expectOk('GetPost',[owner,q.input.id])).targets[0].status,'cancelled');
  assert.equal((await f.invoke('Claim',[60_000_000_000],true)).error,'no_work');
  assert.deepEqual(await f.expectOk('GetBackroomActivityDraft',[owner,d.input.event_id]),d);
});
test('uncertain provider checkpoint is quarantined on lease expiry, never automatically resent',async t=>{
  const f=fixture(t);await f.init();const d=activity('uncertain');
  await f.expectOk('SaveBackroomActivityDraft',[owner,d]);
  const q=queued(d,f.now,'uncertain');await f.expectOk('CreatePost',[q.input,q.key,q.requestHash]);
  const target=await f.expectOk('Claim',[1_000_000_000],true);
  await f.expectOk('SaveProgress',[target.id,target.lease_token,{stage:'x.create',unsafe:true,data:{fixture:true}}]);
  f.open();f.advance(1001);
  assert.equal((await f.invoke('Claim',[60_000_000_000],true)).error,'no_work');
  const post=await f.expectOk('GetPost',[owner,q.input.id]);
  assert.equal(post.targets[0].status,'needs_attention');
  assert.equal(post.targets[0].remote_id,'');
  assert.deepEqual(await f.expectOk('GetBackroomActivityDraft',[owner,d.input.event_id]),d);
});
