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
test('actual private service binding provisions once with encrypted credentials, no public route, no provider call and no alarm',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'private-provision-'));let mf:Miniflare|undefined;const db=new Database(':memory:');
 try{
  const config={deploymentId:'provision-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)};
  const profile=await createRuntimeProfile(config);createStore(db,{now:()=>new Date().toISOString(),randomUUID:()=>crypto.randomUUID()});db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('status-test','original');const exported=await exportCanonicalState(db,profile);
  const target=path.join(dir,'target.mjs'),bridge=path.join(dir,'bridge.mjs');
  await build({entryPoints:['test/fixtures/private-provisioning-worker.ts'],outfile:target,bundle:true,format:'esm',platform:'browser',external:['cloudflare:workers']});
  await build({entryPoints:['src/cloudflare/private-provisioning-bridge.ts'],outfile:bridge,bundle:true,format:'esm',platform:'browser'});
  const now=Date.now(),manifest={version:1,accountId:'a'.repeat(32),objectName:'pinned',objectId:'0'.repeat(64),profileFingerprint:profile.fingerprint,snapshotDigest:exported.digest,nonce:'b'.repeat(64),issuedAt:now-1000,expiresAt:now+300000,cutoverReference:'CF_test_containment'};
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
  await mf.dispose();mf=new Miniflare(options());assert.equal((await arm()).status,409);
  ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');assert.deepEqual(await(await ns.get(ns.idFromName('pinned')).fetch('http://private/inspect-test-only')).json(),armedState);
 }finally{await mf?.dispose();db.close();await fs.rm(dir,{recursive:true,force:true});}
});
test('uncertain claim durability consumes attempt across reconstructed provisioner before any SQL mutation',async()=>{
 const db=new Database(':memory:');try{
  const now=Date.now(),config={deploymentId:'uncertain-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)},profile=await createRuntimeProfile(config);
  createStore(db,{now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()});const exported=await exportCanonicalState(db,profile);
  const manifest={version:1,accountId:'a'.repeat(32),objectName:'pinned',objectId:'1'.repeat(64),profileFingerprint:profile.fingerprint,snapshotDigest:exported.digest,nonce:'b'.repeat(64),issuedAt:now,expiresAt:now+60000,cutoverReference:'CF_test_containment'};
  const env={PROVISION_OBJECT_NAME:'pinned',SYNC_ENABLED:'false',SYNC_PROFILE:JSON.stringify(config),SYNC_ENVELOPE_KEY:Buffer.alloc(32,7).toString('base64'),SYNC_KEY_VERSION:'v1',SYNC_ACCOUNT_ID:manifest.accountId,PROVISION_MANIFEST:JSON.stringify(manifest),PROVISION_CAPABILITY:'c'.repeat(64)};
  const kv=new Map<string,unknown>();let sql=0;
  const storage:ProvisionStorage={get:async<T>(k:string)=>kv.get(k) as T|undefined,put:async(k,v)=>{kv.set(k,v);},sync:async()=>{throw Error('Lost durability acknowledgment');},transactionSync:f=>f(),sql:{exec(q){sql++;assert.ok(q.startsWith('SELECT name FROM sqlite_master'));return {toArray:()=>[]};}}};
  const request=()=>new Request('http://private/provision',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${env.PROVISION_CAPABILITY}`},body:JSON.stringify({nonce:manifest.nonce,document:exported.document,credentials:{}})});
  assert.equal((await new PrivateProvisioner(storage,env,manifest.objectId,()=>now).run(request())).status,409);assert.equal(sql,1);assert.equal(kv.size,1);
  assert.equal((await new PrivateProvisioner(storage,env,manifest.objectId,()=>now).run(request())).status,409);assert.equal(sql,1);
 }finally{db.close();}
});
test('local helper refuses external target before reading secrets and never retries failed transmission',async()=>{
 let read=false,calls=0;const input={async *[Symbol.asyncIterator](){read=true;yield Buffer.from(JSON.stringify({capability:'a'.repeat(64),nonce:'b'.repeat(64),document:'{}',credentials:{}}));}};
 await assert.rejects(provisionLocal('https://example.com',input));assert.equal(read,false);
 await assert.rejects(provisionLocal('http://127.0.0.1:8787',input,async()=>{calls++;return new Response('',{status:409});}));assert.equal(calls,1);
});
test('activation helper sends only a capability header and no body to loopback once',async()=>{
 const input={async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({capability:'a'.repeat(64)}));}};let calls=0;
 await activateLocal('http://127.0.0.1:8787',input,async(url,init)=>{calls++;assert.equal(String(url),'http://127.0.0.1:8787/activate');assert.equal(init?.body,undefined);assert.equal(init?.redirect,'error');return Response.json({status:'initial-alarm-armed'});});assert.equal(calls,1);
});
test('resolution helper uses read-only loopback GET and returns only validated target fields',async()=>{
 const input={async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({capability:'a'.repeat(64)}));}},target={accountId:'b'.repeat(32),objectName:'pinned',objectId:'c'.repeat(64),profileFingerprint:'d'.repeat(64)};
 assert.deepEqual(await resolveLocal('http://127.0.0.1:8787',input,async(url,init)=>{assert.equal(String(url),'http://127.0.0.1:8787/resolve');assert.equal(init?.method,'GET');assert.equal(init?.body,undefined);return Response.json(target);}),target);
 await assert.rejects(resolveLocal('http://127.0.0.1:8787',input,async()=>Response.json({...target,unexpected:'not allowed'})));
});
test('status helper sends read-only loopback request and returns only an exact matching nonsecret receipt',async()=>{
 const {statusLocal}=await import('../src/cloudflare/status-local.js');
 const expected={capability:'a'.repeat(64),objectId:'b'.repeat(64),profileFingerprint:'c'.repeat(64),digest:'d'.repeat(64)};
 const input={async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(expected));}};
 const receipt={status:'provisioned-disabled-verified',objectId:expected.objectId,profileFingerprint:expected.profileFingerprint,digest:expected.digest,counts:{meta:0,sync_runs:0,courses:0,assignments:0,snapshots:0,pending_assignment_projections:0},keyVersion:'v1',runtime:{revision:0,cycle:0,stage:'source',phase:'ready'},alarm:null};
 let calls=0;
 assert.deepEqual(await statusLocal('http://127.0.0.1:8787',input,async(url,init)=>{calls++;assert.equal(String(url),'http://127.0.0.1:8787/status');assert.equal(init?.method,'GET');assert.equal(init?.body,undefined);assert.equal(init?.redirect,'error');return Response.json(receipt);}),receipt);assert.equal(calls,1);
 for(const response of [{...receipt,secret:'fake-sensitive'},{...receipt,digest:'e'.repeat(64)},{...receipt,counts:{...receipt.counts,secret:'fake-sensitive'}},{...receipt,runtime:{...receipt.runtime,secret:'fake-sensitive'}},{...receipt,runtime:{...receipt.runtime,revision:1}}]){
  await assert.rejects(statusLocal('http://127.0.0.1:8787',input,async()=>Response.json(response)),error=>error instanceof Error&&!error.message.includes('fake-sensitive'));
 }
 let read=false;const unread={async *[Symbol.asyncIterator](){read=true;yield Buffer.from(JSON.stringify(expected));}};
 await assert.rejects(statusLocal('https://example.com',unread));assert.equal(read,false);
});
