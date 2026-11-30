import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import {createStore} from '../src/store/core.js';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
import {provisionLocal} from '../src/cloudflare/provision-local.js';
import {activateLocal} from '../src/cloudflare/activate-local.js';
import {resolveLocal} from '../src/cloudflare/resolve-local.js';
import {PrivateProvisioner,type ProvisionStorage} from '../src/cloudflare/private-provisioning.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
test('historical v2 private provisioning/status/activation works inside workerd with preserved run43 and no provider call',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'private-provision-'));let mf:Miniflare|undefined;const db=new Database(':memory:');
 try{
  const config={deploymentId:'provision-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)};
  const profile=await createRuntimeProfile(config);createStore(db,{now:()=>new Date().toISOString(),randomUUID:()=>crypto.randomUUID()});db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('status-test','original');db.prepare("INSERT INTO sync_runs(id,started_at,status) VALUES(43,'2026-11-03T00:00:00.000Z','running')").run();db.prepare("INSERT INTO sync_runs(id,started_at,finished_at,status) VALUES(44,'2026-11-03T01:00:00.000Z','2026-11-03T01:05:00.000Z','ok')").run();const originalRun=db.prepare('SELECT * FROM sync_runs WHERE id=43').get();const exported=await exportCanonicalState(db,profile);
  const target=path.join(dir,'target.mjs'),bridge=path.join(dir,'bridge.mjs');
  await build({entryPoints:['test/fixtures/private-provisioning-worker.ts'],outfile:target,bundle:true,format:'esm',platform:'browser',external:['cloudflare:workers']});
  await build({entryPoints:['src/cloudflare/private-provisioning-bridge.ts'],outfile:bridge,bundle:true,format:'esm',platform:'browser'});
  const now=Date.now(),manifest={version:2,accountId:'a'.repeat(32),objectName:'pinned',objectId:'0'.repeat(64),profileFingerprint:profile.fingerprint,snapshotDigest:exported.digest,nonce:'b'.repeat(64),issuedAt:now-1000,expiresAt:now+300000,cutoverReference:'CF_test_containment',historicalDisposition:{version:1,profileFingerprint:profile.fingerprint,snapshotDigest:exported.digest,cutoverReference:'CF_test_containment',decision:'exclude-exact-imported-history-from-new-writer',decidedAt:new Date(now-2000).toISOString(),authorizationReference:'CF_workerd_user_approval',notionCredentialRevocationReference:'CF_workerd_revocation',oldExecutorTermination:'unproven',oldRemoteEffects:'unresolved',residualCanvasAccess:'accepted-unproven',originalRuns:[originalRun]}};
  const bindings={PROVISION_OBJECT_NAME:'pinned',SYNC_ENABLED:'false',SYNC_PROFILE:JSON.stringify(config),SYNC_ENVELOPE_KEY:Buffer.alloc(32,7).toString('base64'),SYNC_KEY_VERSION:'v1',SYNC_ACCOUNT_ID:manifest.accountId,PROVISION_MANIFEST:JSON.stringify(manifest),PROVISION_CAPABILITY:'c'.repeat(64)};
  const scripts={target:await fs.readFile(target,'utf8'),bridge:await fs.readFile(bridge,'utf8')};
  let entrypoint='PrivateProvisioning',binding='PRIVATE_PROVISIONING';
  const options=()=>({host:'127.0.0.1',port:0,durableObjectsPersist:path.join(dir,'persist'),workers:[{name:'bridge',modules:true,script:scripts.bridge,compatibilityDate:'2026-07-01',serviceBindings:{[binding]:{name:'target',entrypoint}}},{name:'target',modules:true,script:scripts.target,compatibilityDate:'2026-07-01',bindings,durableObjects:{SYNC_OBJECT:{className:'ConfiguredCanvasSyncObject',useSQLite:true}},outboundService:()=>{throw Error('Provider request forbidden');}}]});
  bindings.PROVISION_MANIFEST='';mf=new Miniflare(options());await mf.ready;const beforeResolveFiles=await fs.readdir(path.join(dir,'persist'),{recursive:true}).catch(()=>[]);
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/resolve',{headers:{Authorization:'Bearer wrong'}})).status,409);
  const resolvedResponse=await mf.dispatchFetch('http://127.0.0.1/resolve',{headers:{Authorization:`Bearer ${bindings.PROVISION_CAPABILITY}`}});assert.equal(resolvedResponse.status,200);const resolved=await resolvedResponse.json() as any;
  assert.equal(resolved.objectName,'pinned');assert.equal(resolved.profileFingerprint,profile.fingerprint);
  const disk=await fs.readdir(path.join(dir,'persist'),{recursive:true}).catch(()=>[]);assert.deepEqual(disk.filter(p=>String(p).endsWith('.sqlite')),beforeResolveFiles.filter(p=>String(p).endsWith('.sqlite')),'resolve must not instantiate a stored Durable Object');
  let ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');manifest.objectId=ns.idFromName('pinned').toString();assert.equal(resolved.objectId,manifest.objectId);bindings.PROVISION_MANIFEST=JSON.stringify(manifest);await mf.setOptions(options());
  const payload={nonce:manifest.nonce,document:exported.document,credentials:{canvasAccessToken:'fake-canvas-secret',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:Date.now()+86400000,notionAccessToken:'fake-notion'}};
  const request=(headers:Record<string,string>={})=>({method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${bindings.PROVISION_CAPABILITY}`,...headers},body:JSON.stringify(payload)});
  assert.equal((await (await mf.getWorker('target')).fetch('https://public/provision',request())).status,404);
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/provision',request({Origin:'https://evil.example'}))).status,404);
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/provision',request({Authorization:'Bearer wrong'}))).status,409);
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/provision',{...request(),body:JSON.stringify({...payload,document:'{}'})})).status,409);
  bindings.SYNC_ENABLED='true';await mf.setOptions(options());assert.equal((await mf.dispatchFetch('http://127.0.0.1/provision',request())).status,409);bindings.SYNC_ENABLED='false';
  bindings.PROVISION_MANIFEST=JSON.stringify({...manifest,expiresAt:now-1});await mf.setOptions(options());assert.equal((await mf.dispatchFetch('http://127.0.0.1/provision',request())).status,409);bindings.PROVISION_MANIFEST=JSON.stringify(manifest);await mf.setOptions(options());
  const ok=await mf.dispatchFetch('http://127.0.0.1/provision',request());assert.equal(ok.status,200,await ok.clone().text());assert.equal((await ok.json() as any).status,'provisioned-disabled');
  ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');let state=await (await ns.get(ns.idFromName('pinned')).fetch('http://private/inspect-test-only')).json() as any;
  assert.equal(state.claim.phase,'complete');assert.equal(state.alarm,null);assert.ok(state.tables.some((t:any)=>t.name==='configured_runtime_v1'));assert.ok(!JSON.stringify(state.credentials).includes('fake-'));
  await mf.dispose();mf=new Miniflare(options());
  const statusRequest=()=>mf!.dispatchFetch('http://127.0.0.1/status',{headers:{Authorization:`Bearer ${bindings.PROVISION_CAPABILITY}`}});
  const object=()=>mf!.getDurableObjectNamespace('SYNC_OBJECT','target').then(n=>n.get(n.idFromName('pinned')));
  const snapshot=async()=>await(await (await object()).fetch('http://private/snapshot-test-only')).json();
  const immutable=await snapshot();
  const status=await statusRequest();assert.equal(status.status,200,await status.clone().text());
  const receipt=await status.json() as any;
  assert.deepEqual(receipt,{status:'provisioned-disabled-verified',objectId:manifest.objectId,profileFingerprint:profile.fingerprint,digest:manifest.snapshotDigest,counts:exported.counts,keyVersion:'v1',runtime:{revision:0,cycle:0,stage:'source',phase:'ready'},alarm:null});
  assert.ok(!JSON.stringify(receipt).includes('fake-'));assert.ok(!JSON.stringify(receipt).includes(bindings.SYNC_ENVELOPE_KEY));
  assert.deepEqual(await snapshot(),immutable,'status must not mutate SQL, claim, or alarm');
  assert.equal((await (await mf.getWorker('target')).fetch('https://public/status')).status,404);
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/status',{headers:{Authorization:`Bearer ${bindings.PROVISION_CAPABILITY}`,Origin:'https://evil.example'}})).status,404);
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/status',{headers:{Authorization:'Bearer wrong'}})).status,409);
  for(const changed of [{objectId:'9'.repeat(64)},{profileFingerprint:'9'.repeat(64)},{expiresAt:now-1}]){
   bindings.PROVISION_MANIFEST=JSON.stringify({...manifest,...changed});await mf.setOptions(options());assert.equal((await statusRequest()).status,409);
  }
  bindings.PROVISION_MANIFEST=JSON.stringify(manifest);bindings.SYNC_ENABLED='true';await mf.setOptions(options());assert.equal((await statusRequest()).status,409);
  bindings.SYNC_ENABLED='false';await mf.setOptions(options());
  const originalClaim=await(await(await object()).fetch('http://private/receipt-test-only')).json() as any;
  for(const altered of [{phase:'complete'},{...originalClaim,initializedDigest:'9'.repeat(64)},{...originalClaim,unexpected:'fake-secret'},{...originalClaim,phase:'claimed'},{...originalClaim,digest:'9'.repeat(64)},{...originalClaim,nonce:'9'.repeat(64)}]){
   await(await object()).fetch('http://private/receipt-test-only',{method:'POST',body:JSON.stringify(altered)});
   const before=await snapshot();assert.equal((await statusRequest()).status,409);assert.deepEqual(await snapshot(),before);
  }
  await(await object()).fetch('http://private/receipt-test-only',{method:'POST',body:JSON.stringify(originalClaim)});
  assert.deepEqual(await snapshot(),immutable);
  const runtime=await(await(await object()).fetch('http://private/runtime-test-only')).json() as any;
  for(const altered of [{...runtime,revision:1},{...runtime,receiptId:'CF_corrupt'},{...runtime,cycle:1}]){
   await(await object()).fetch('http://private/runtime-test-only',{method:'POST',body:JSON.stringify(altered)});
   const before=await snapshot();assert.equal((await statusRequest()).status,409);assert.deepEqual(await snapshot(),before);
  }
  await(await object()).fetch('http://private/runtime-test-only',{method:'POST',body:JSON.stringify(runtime)});
  assert.deepEqual(await snapshot(),immutable);
  const guard=async(kind:string,value?:unknown)=>await(await(await object()).fetch('http://private/guards-test-only',{method:'POST',body:JSON.stringify({kind,value})})).json();
  for(const [kind,value] of [['alarm',Date.now()+600000],['activation',{phase:'claimed'}]] as const){
   await guard(kind,value);const before=await snapshot();assert.equal((await statusRequest()).status,409);assert.deepEqual(await snapshot(),before);await guard(kind,null);
  }
  await guard('auth-phase','refreshing');let changed=await snapshot();assert.equal((await statusRequest()).status,409);assert.deepEqual(await snapshot(),changed);await guard('auth-phase','ready');
  await guard('meta','tampered');changed=await snapshot();assert.equal((await statusRequest()).status,409);assert.deepEqual(await snapshot(),changed);await guard('meta','original');
  const missing=await guard('drop-wake');const missingSnapshot=await snapshot();assert.equal((await statusRequest()).status,409);assert.deepEqual(await snapshot(),missingSnapshot,'status must not recreate missing schema');await guard('restore-wake',missing);
  assert.deepEqual(await snapshot(),immutable);
  assert.deepEqual(await(await statusRequest()).json(),receipt);
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/provision',request())).status,409);
  bindings.PROVISION_MANIFEST=JSON.stringify({...manifest,nonce:'d'.repeat(64)});payload.nonce='d'.repeat(64);await mf.setOptions(options());
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/provision',request())).status,409);
  // Keep the actual alarm in the future solely for this local activation test.
  ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');const due=await(await ns.get(ns.idFromName('pinned')).fetch('http://private/delay-test-only')).json() as any;
  const activation=await build({stdin:{contents:`
   import BaseWorker,{ConfiguredCanvasSyncObject as Base,PrivateActivation} from './src/cloudflare/private-activation-worker.ts';
   export {PrivateActivation};export default BaseWorker;
   export class ConfiguredCanvasSyncObject extends Base {
    constructor(ctx,env){super(ctx,env);this.testStorage=ctx.storage;}
    async fetch(request){if(new URL(request.url).pathname==='/inspect-test-only')return Response.json({claim:await this.testStorage.get('private-activation-claim-v1')??null,alarm:await this.testStorage.getAlarm(),wake:this.testStorage.sql.exec('SELECT document FROM configured_wake_v1').toArray()[0].document});return super.fetch(request);}
   }`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers']});
  const bridgeActivation=await build({entryPoints:['src/cloudflare/private-activation-bridge.ts'],bundle:true,write:false,format:'esm',platform:'browser'});
  scripts.target=activation.outputFiles[0]!.text;scripts.bridge=bridgeActivation.outputFiles[0]!.text;entrypoint='PrivateActivation';binding='PRIVATE_ACTIVATION';bindings.SYNC_ENABLED='true';
  Object.assign(bindings,{ACTIVATION_CAPABILITY:'e'.repeat(64),ACTIVATION_MANIFEST:JSON.stringify({...manifest,nonce:'f'.repeat(64),issuedAt:Date.now()-1000,expiresAt:Date.now()+300000})});await mf.setOptions(options());
  const arm=()=>mf!.dispatchFetch('http://127.0.0.1/activate',{method:'POST',headers:{Authorization:`Bearer ${'e'.repeat(64)}`}});
  const armed=await arm();assert.equal(armed.status,200,await armed.clone().text());assert.equal((await armed.json() as any).status,'initial-alarm-armed');
  ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');const armedState=await(await ns.get(ns.idFromName('pinned')).fetch('http://private/inspect-test-only')).json() as any;
  assert.equal(armedState.alarm,due.dueAt);assert.equal(armedState.claim.phase,'claimed');assert.equal(JSON.parse(armedState.wake).revision,0);assert.equal(JSON.parse(armedState.wake).phase,'ready');
  const liveHeaders={Authorization:`Bearer ${'e'.repeat(64)}`};
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/live-status',{headers:{Authorization:'Bearer wrong'}})).status,409);
  assert.equal((await mf.dispatchFetch('http://127.0.0.1/live-status',{headers:{...liveHeaders,Origin:'https://evil.example'}})).status,404);
  assert.equal((await(await mf.getWorker('target')).fetch('https://public/live-status',{headers:liveHeaders})).status,404);
  const live=await mf.dispatchFetch('http://127.0.0.1/live-status',{headers:liveHeaders});assert.equal(live.status,200,await live.clone().text());
  const telemetry=await live.json() as any;assert.equal(telemetry.state,'ready');assert.equal(telemetry.completedNewCycles,0);assert.equal(telemetry.latestCompletedNewRun,null);assert.equal(telemetry.currentRun.id,45);assert.equal(telemetry.alarm,due.dueAt);
  await mf.dispose();mf=new Miniflare(options());assert.equal((await arm()).status,409);
  const restoredLive=await mf.dispatchFetch('http://127.0.0.1/live-status',{headers:liveHeaders});assert.equal(restoredLive.status,200);assert.deepEqual(await restoredLive.json(),telemetry);
  ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');assert.deepEqual(await(await ns.get(ns.idFromName('pinned')).fetch('http://private/inspect-test-only')).json(),armedState);
 }finally{await mf?.dispose();db.close();await fs.rm(dir,{recursive:true,force:true});}
});
