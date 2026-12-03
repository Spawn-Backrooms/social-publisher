// Opt-in synthetic receiver for native-activity-bridge.mjs. The HTTP caller
// receives only review references. The receiver retains keys, policy and openings.
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const hash = text => createHash('sha256').update(text).digest('hex');
const digest = text => 'sha256:' + hash(text);
export async function activityOriginFixture(coreRoot, ringsRoot, source) {
  const module = (root, path) => import(pathToFileURL(resolve(root, path)).href);
  const core = await module(coreRoot, 'protocol/spawn-backend/src/backroom-privacy/knowledge-release-offline.ts');
  const {dualReleaseSigningBytes} = await module(coreRoot, 'protocol/spawn-backend/src/backroom-privacy/knowledge-release-profile.ts');
  const rings = await module(ringsRoot, 'dist/client/index.js');
  const sample = JSON.parse(await readFile(resolve(coreRoot, 'protocol/tests/fixtures/knowledge-release-offline-v1/release.json'), 'utf8'));
  const template = JSON.parse(sample.canonicalRelease);
  const ed = generateKeyPairSync('ed25519'), pq = generateKeyPairSync('ml-dsa-65');
  const pub = key => key.publicKey.export({format:'der',type:'spki'}).toString('base64');
  const binding = {issuerId:template.source.ownerId,installationId:null,keyEpoch:1,ed25519KeyId:'fixture-ed',mlDsa65KeyId:'fixture-pq'};
  const trustedKeys = {source: template.source, binding, ed25519PublicKey:pub(ed), mlDsa65PublicKey:pub(pq)};
  const signer = {dualReleaseSigningBytes, signEd25519: msg => sign(null,msg,ed.privateKey), signMlDsa65: msg => sign(null,msg,pq.privateKey)};
  const owner = {tenant_id:'fixture-project', sub:'fixture-owner'};
  const recipient = {ownerId:owner.sub, projectId:owner.tenant_id, audienceId:'fixture-publisher'};
  const selectionId = 'publisher-text';
  const records = new Map(), current = new Map(), refs = {};
  async function releaseFor(text) {
    const now = Date.now();
    const descriptor = await rings.describeReleaseBytes('text/plain', new TextEncoder().encode(text));
    const object = await rings.createKnowledgeBinding({purpose:'artifact', id:selectionId}, descriptor);
    const model = template.selection[0];
    const asset = {kind:'asset',selectionId,dependencies:[],ownerId:model.ownerId,rightsDecision:model.rightsDecision,
      license:null,attribution:model.attribution,object:object.binding};
    const release = {...template, issuedAt:String(now-1000), expiresAt:String(now+600000), recipient, purpose:'review',
      selection:[...template.selection,asset]};
    const receipt = core.encodeOfflineReleaseReceipt(await rings.attestKnowledgeReleaseSelection(release, binding, signer));
    const manifestSha256 = hash(receipt.canonicalRelease);
    const policy = {schema:core.OFFLINE_RELEASE_POLICY, verifier:core.OFFLINE_RELEASE_VERIFIER, policyEpoch:1, observedAtMs:now,
      expected:{source:template.source, recipient, purpose:'review',releaseId:release.releaseId, manifestSha256}, trustedKeys};
    return {receipt, policy, opening:{kind:'artifact',object:object.opening}};
  }
  const textFor = summary => 'Fixture Creator: '+summary+'\n\nhttps://spawnbackrooms.com/fixture';
  const original = await releaseFor(textFor('Synthetic reviewed output'));
  const revised = await releaseFor(textFor('Revised synthetic output'));
  for (const label of ['cancel','uncertain','revision']) {
    const isRevised = label === 'revision';
    const data = isRevised ? revised : original;
    const sourceHash = isRevised ? digest('revised reviewed output') : source;
    const work = digest('fixture-work-'+(isRevised ? 'uncertain' : label));
    const eventId = digest(['spawn.backroom-activity.v1',work,sourceHash,'result_verified','fixture-account'].join('\n'));
    const review = {schema:'spawn.publisher.activity-review.v1', reviewer_id:'fixture-local-reviewer',decision:'accepted',owner,
      event_id:eventId, account_ref:'fixture-account', source_sha256:sourceHash,
      text_sha256:digest(textFor(isRevised ? 'Revised synthetic output' : 'Synthetic reviewed output')),
      selection_id:selectionId, manifest_sha256:'sha256:'+data.policy.expected.manifestSha256};
    const record = (name, data, changed={}) => {
      const reviewJSON = JSON.stringify({...review, ...changed});
      refs[name] = digest(reviewJSON);
      records.set(refs[name], {...data, reviewJSON, fence:refs[name]});
      current.set(refs[name],refs[name]);
    };
    record(label,data);
    if (label==='cancel') {
      const invalid=structuredClone(data);
      invalid.receipt.evidence.ed25519 = Buffer.alloc(64).toString('base64');
      record('withdrawn',data,{reviewer_id:'fixture-withdrawn'});
      record('bad_signature',invalid,{reviewer_id:'fixture-bad-signature'});
      record('bad_opening',{...data,opening:revised.opening},{reviewer_id:'fixture-bad-opening'});
      record('other_owner',data,{owner:{...owner,sub:'another-owner'}});
      record('rejected',data,{decision:'rejected'});
      record('wrong_text',revised,{manifest_sha256:'sha256:'+revised.policy.expected.manifestSha256});
    }
  }
  return {refs, ports:{
    async resolveReview(_owner, _event, ref) {
      const snapshot=records.get(ref) ?? null;
      if(ref===refs.withdrawn) current.delete(ref); // Authority changes after the snapshot was captured.
      return snapshot;
    },
    isCurrent:(_db, _owner, _event, ref, fence) => current.get(ref) === fence,
    verifyOrigin:(receipt,policy,now) => core.verifyOfflineKnowledgeRelease(rings,receipt,policy,now),
    verifyReleasedObjectBytes:rings.verifyReleasedObjectBytes,
  }};
}
