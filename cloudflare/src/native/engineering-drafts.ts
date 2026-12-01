import {NativeError,validOwner,type NativeDatabase,type NativeHandlers,type Wire} from './database.ts';
const DIGEST=/^sha256:[a-f0-9]{64}$/;
const ACCOUNT=/^[A-Za-z0-9_-]{1,128}$/;
const PROVIDER=/^[0-9]{1,30}$/;
function need(ok:unknown,code='conflict'):asserts ok {if(!ok)throw new NativeError(code);}
const keys=(v:any,k:string[])=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
function validate(db:NativeDatabase,owner:Wire,d:any){
  need(validOwner(owner)&&keys(d,['state','input','public','provider_user_id','created_at_ms'])&&d.state==='held_draft'&&Number.isSafeInteger(d.created_at_ms)&&d.created_at_ms>=0);
  const i=d.input,c=i?.claim;
  need(keys(i,['claim','milestone_ref','account_ref','milestone_id','projection_sha256'])&&keys(c,['schema','kind','verdict','evidence_sha256'])&&c.schema==='spawn.engineering-milestone.v1'&&c.kind==='verified_outcome'&&['pass','fail','inconclusive'].includes(c.verdict));
  need([i.milestone_ref,i.milestone_id,i.projection_sha256,c.evidence_sha256].every(x=>typeof x==='string'&&DIGEST.test(x))&&typeof i.account_ref==='string'&&ACCOUNT.test(i.account_ref)&&typeof d.provider_user_id==='string'&&PROVIDER.test(d.provider_user_id));
  const status=c.verdict==='pass'?'passing verdict':c.verdict==='fail'?'failing verdict':'inconclusive verdict';
  need(keys(d.public,['destination','text'])&&d.public.destination==='@SpawnBackrooms'&&d.public.text==='SPAWN is building SPAWN. Our private engineering benchmark received an independent '+status+'. The outcome is available to the coordinator through SPAWN. This is a local benchmark, not a production performance claim.');
  const a=db.ownedAccount(owner,i.account_ref);
  need(a.platform==='x'&&a.identity?.id===d.provider_user_id&&String(a.identity?.username).toLowerCase()==='spawnbackrooms');
}
function ready(db:NativeDatabase){
  if(!db.one('SELECT 1 FROM ns_schema WHERE version=2'))throw new NativeError('admission_unavailable');
}
export const engineeringDraftHandlers:NativeHandlers={
  SaveEngineeringDraft(db,[owner,draft]){
    ready(db);validate(db,owner,draft);
    const i=draft.input;
    const row=db.one<{body:string}>('SELECT body FROM ns_engineering_drafts WHERE owner_tenant=? AND owner_subject=? AND (milestone_id=? OR milestone_ref=?)',owner.tenant_id,owner.sub,i.milestone_id,i.milestone_ref);
    if(row){const prior=JSON.parse(row.body);validate(db,owner,prior);need(JSON.stringify({...draft,created_at_ms:prior.created_at_ms})===JSON.stringify(prior),'idempotency');return prior;}
    const saved={...draft,created_at_ms:db.now};
    db.rows('INSERT INTO ns_engineering_drafts(owner_tenant,owner_subject,milestone_id,milestone_ref,body) VALUES(?,?,?,?,?)',owner.tenant_id,owner.sub,i.milestone_id,i.milestone_ref,JSON.stringify(saved));
    return saved;
  },
  GetEngineeringDraft(db,[owner,id]){
    ready(db);need(validOwner(owner)&&typeof id==='string'&&DIGEST.test(id));
    const row=db.one<{body:string}>('SELECT body FROM ns_engineering_drafts WHERE owner_tenant=? AND owner_subject=? AND milestone_id=?',owner.tenant_id,owner.sub,id);
    need(row,'not_found');const draft=JSON.parse(row.body);validate(db,owner,draft);need(draft.input.milestone_id===id);return draft;
  },
};
