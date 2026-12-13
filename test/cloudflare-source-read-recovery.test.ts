import test from 'node:test';
import assert from 'node:assert/strict';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {configuredHttp} from './fixtures/configured-http.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';
import {prepareSourceReadRecoveryPlan,executeSourceReadRecovery,authorizeFailedSourceReadRetry} from '../src/cloudflare/source-read-recovery.js';
const raw=(f:any,t:string)=>JSON.parse(f.db.prepare(`SELECT document FROM ${t}`).get().document);
async function fixture(phase='assignments'){
 const f=await historicalFixture({initialize:true}),initial=await exportCanonicalState(f.db,f.profile);
 f.kv.set('private-provisioning-claim-v1',{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'complete',initializedDigest:initial.digest});f.kv.set('private-activation-claim-v1',{nonce:'c'.repeat(64),digest:f.snapshot.digest,phase:'claimed'});
 const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(f.storage,f.profile,key,'v1'),network=configuredHttp(f.profile);let now=f.now;
 const deps={now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()};
 const target=phase==='groups'?'/assignment_groups':'/assignments';
 const runtime=new ConfiguredSyncRuntime(f.storage,f.profile,deps,auth,{fetch:async(input,init)=>{if(new URL(String(input)).pathname.endsWith(target))throw Error('synthetic interrupted list GET');return network.fetch(input,init);},requestBudget:50,operationTimeoutMs:20000},()=>now);
 for(let i=0;i<6;i++){const inspected=await runtime.inspect();now=inspected.wake!.dueAt;try{await runtime.alarm({setAlarm:async()=>{}});}catch{break;}}
 assert.equal(raw(f,'configured_canonical_cycle_v1').phase,phase);assert.equal(raw(f,'configured_canonical_cycle_v1').status,'reading');
 const storage=Object.assign(f.storage,{getAlarm:async()=>null as number|null}),context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan,keyVersion:'v1'};
 const plan=await prepareSourceReadRecoveryPlan(storage,f.profile,context);
 return {...f,storage,context,auth,plan,deps,network,get now(){return now;},setNow(n:number){now=n;}};
}
const assignment={id:42,course_id:7,name:'Recovered',submission_types:[],submission:{assignment_id:42,user_id:123,excused:null,workflow_state:'submitted'}};
test('expired-horizon 4xx recovery reproduces a blocked source wake across restart without replay or canonical changes',async()=>{
 const f=await fixture('groups');try{
  const before=await exportCanonicalState(f.db,f.profile),runtimeBefore=raw(f,'configured_runtime_v1');
  f.setNow(f.now+86400001);let recoveryCalls=0;
  const result=await executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,
   {planDigest:f.plan.planDigest,authorizationReference:'CF_test_failed_groups_recovery'},
   {fetch:async()=>{recoveryCalls++;return new Response('{}',{status:403});},now:()=>f.now,dependencies:f.deps});
  assert.equal(result.phase,'failed');assert.equal(recoveryCalls,1);
  const source=raw(f,'configured_canonical_cycle_v1');
  assert.equal(source.phase,'groups');assert.equal(source.status,'reading');
  assert.equal(source.revision,runtimeBefore.source.revision+2);
  assert.deepEqual(raw(f,'configured_runtime_v1'),runtimeBefore);
  assert.equal(raw(f,'configured_wake_v1').phase,'running');
  assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'uncertain');
  assert.equal(raw(f,'configured_compact_journal_v3').active.phase,'uncertain');
  const receipt=JSON.parse((f.db.prepare("SELECT document FROM source_list_read_recovery_v1 WHERE name='result'").get() as any).document);
  assert.equal(receipt.horizonExpired,true);assert.equal(receipt.diagnostic.firstFailure.httpStatusClass,4);
  let providerCalls=0,alarms=0;
  const restarted=new ConfiguredSyncRuntime(f.storage,f.profile,f.deps,f.auth,
   {fetch:async()=>{providerCalls++;throw Error('must not replay');},requestBudget:50,operationTimeoutMs:20000},()=>f.now);
  await restarted.alarm({setAlarm:async()=>{alarms++;}});
  assert.equal(providerCalls,0);assert.equal(alarms,0);
  await assert.rejects(prepareSourceReadRecoveryPlan(f.storage,f.profile,f.context));
  assert.deepEqual(await exportCanonicalState(f.db,f.profile),before);
  const retry={failedPlanDigest:f.plan.planDigest,authorizationReference:'CF_owner_authorized_retry',now:f.now};
  const authorized=await authorizeFailedSourceReadRetry(f.storage,f.profile,f.context,retry);
  assert.equal(authorized.runtimeRevision,runtimeBefore.revision+1);
  assert.equal(authorized.sourceRevision,source.revision+1);
  assert.equal(raw(f,'configured_compact_coordinator_v3').ready.terminal.resolution.kind,'source-list-read-retry-authorized');
  assert.equal(raw(f,'configured_wake_v1').phase,'ready');
  assert.deepEqual(await exportCanonicalState(f.db,f.profile),before);
  assert.equal(providerCalls,0);assert.equal(recoveryCalls,1);
  await assert.rejects(authorizeFailedSourceReadRetry(f.storage,f.profile,f.context,retry));
  const resumed=new ConfiguredSyncRuntime(f.storage,f.profile,f.deps,f.auth,
   {fetch:f.network.fetch,requestBudget:50,operationTimeoutMs:20000},()=>f.now);
  f.setNow(authorized.dueAt);await resumed.alarm({setAlarm:async()=>{}});
  assert.equal((await f.auth.inspect()).generation,1);
  const refreshed=await resumed.inspect();assert.equal(refreshed.gate.phase,'ready');
  f.setNow(refreshed.wake!.dueAt);await resumed.alarm({setAlarm:async()=>{}});
  assert.equal((await resumed.inspect()).gate.phase,'ready');
  assert.notEqual(raw(f,'configured_canonical_cycle_v1').status,'reading');
 }finally{f.close();}
});
test('one list GET recovery preserves original evidence, publishes audited terminal, and continues observations without replay',async()=>{
 for(const phase of ['groups','assignments']){const f=await fixture(phase);try{
 const before=await exportCanonicalState(f.db,f.profile),oldSource=raw(f,'configured_canonical_cycle_v1');let calls=0;
 const result=await executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_test_recovery'},{fetch:async(input,init)=>{calls++;assert.equal(String(input),f.plan.request.url);assert.equal(init?.method,'GET');return Response.json(phase==='groups'?[]:[assignment]);},now:()=>f.now,dependencies:f.deps});
 assert.equal(result.phase,'reconciled');assert.equal(calls,1);assert.deepEqual(await exportCanonicalState(f.db,f.profile),before);
 assert.equal(raw(f,'configured_canonical_cycle_v1').revision,oldSource.revision+2);assert.equal(raw(f,'configured_compact_coordinator_v3').ready.terminal.resolution.kind,'source-list-read-reconciled');
 assert.deepEqual(JSON.parse((f.db.prepare("SELECT document FROM source_list_read_recovery_v1 WHERE name='source'").get() as any).document),oldSource);
 await assert.rejects(executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_again'},{fetch:async()=>{calls++;throw Error('replay');},now:()=>f.now,dependencies:f.deps}));assert.equal(calls,1);
 const next=new ConfiguredSyncRuntime(f.storage,f.profile,f.deps,f.auth,{fetch:f.network.fetch,requestBudget:50,operationTimeoutMs:20000},()=>f.now);
 const inspected=await next.inspect();f.setNow(inspected.wake!.dueAt);const networkBefore=f.network.calls.length;await next.alarm({setAlarm:async()=>{}});
 if(phase==='assignments'){assert.equal(f.network.calls.length,networkBefore);assert.ok(f.db.prepare('SELECT canvas_id FROM assignments WHERE canvas_id=42').get());}
 assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'ready');
 }finally{f.close();}}
});

test('failed-read retry rejects changed evidence and rolls back publication atomically',async()=>{
 for(const mode of ['result','source','canonical','credentials','alarm','sql','sync']){
  const f=await fixture();try{
   f.setNow(f.now+86400001);
   await executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_failed_fixture'},
    {fetch:async()=>new Response('{}',{status:403}),now:()=>f.now,dependencies:f.deps});
   if(mode==='result'){const r=JSON.parse((f.db.prepare("SELECT document FROM source_list_read_recovery_v1 WHERE name='result'").get() as any).document);r.diagnostic.requestsActive=1;f.db.prepare("UPDATE source_list_read_recovery_v1 SET document=? WHERE name='result'").run(JSON.stringify(r));}
   if(mode==='source'){const s=raw(f,'configured_canonical_cycle_v1');s.revision++;f.db.prepare('UPDATE configured_canonical_cycle_v1 SET document=?').run(JSON.stringify(s));}
   if(mode==='canonical')f.db.prepare("UPDATE assignments SET name='changed'").run();
   if(mode==='credentials'){const c=raw(f,'configured_credentials_v1');c.generation++;f.db.prepare('UPDATE configured_credentials_v1 SET document=?').run(JSON.stringify(c));}
   if(mode==='alarm')f.storage.getAlarm=async()=>1;
   if(mode==='sql'){const exec=f.storage.sql.exec.bind(f.storage.sql);f.storage.sql.exec=(q,...v)=>{if(q.startsWith('UPDATE configured_compact_coordinator_v3'))throw Error('publication rollback');return exec(q,...v);};}
   if(mode==='sync')f.failSync();
   const before=await exportCanonicalState(f.db,f.profile),runtime=raw(f,'configured_runtime_v1');
   await assert.rejects(authorizeFailedSourceReadRetry(f.storage,f.profile,f.context,{failedPlanDigest:f.plan.planDigest,authorizationReference:'CF_retry_fixture',now:f.now}));
   assert.deepEqual(await exportCanonicalState(f.db,f.profile),before);
   assert.equal(raw(f,'configured_runtime_v1').revision,runtime.revision+(mode==='sync'?1:0));
   if(mode!=='sync')assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='source_failed_read_retry_v1'").get(),undefined);
   else await assert.rejects(authorizeFailedSourceReadRetry(f.storage,f.profile,f.context,{failedPlanDigest:f.plan.planDigest,authorizationReference:'CF_retry_fixture',now:f.now}));
  }finally{f.close();}
 }
});

test('actual workerd private failed-read recovery persists one audit across restart and default HTTP stays closed',async()=>{
 const {build}=await import('esbuild'),{Miniflare}=await import('miniflare');
 const fs=await import('node:fs/promises'),os=await import('node:os'),path=await import('node:path');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'failed-read-worker-')),f=await fixture();let mf:InstanceType<typeof Miniflare>|undefined;
 try{
  const code=`import {ConfiguredCanvasSyncObject} from './src/cloudflare/failed-source-recovery-worker.ts';
   export {default} from './src/cloudflare/failed-source-recovery-worker.ts';
   export class Fixture extends ConfiguredCanvasSyncObject {
    constructor(ctx,env){super(ctx,env);this.testState=ctx;}
    async fetch(r){const s=this.testState.storage,p=new URL(r.url).pathname;
     if(p==='/setup'){const f=await r.json();for(const t of f.tables){s.sql.exec(t.sql);for(const row of t.rows){const k=Object.keys(row);s.sql.exec('INSERT INTO '+t.name+' ('+k.join(',')+') VALUES ('+k.map(()=>'?').join(',')+')',...k.map(n=>row[n]));}}for(const [k,v] of f.kv)await s.put(k,v);return new Response('ok');}
     if(p==='/inspect'){const alarm=await s.getAlarm();await s.deleteAlarm();return Response.json({alarm,wake:JSON.parse(s.sql.exec('SELECT document FROM configured_wake_v1').one().document),audits:s.sql.exec('SELECT * FROM source_failed_read_retry_v1').toArray()});}
     return super.fetch(r);}}
  `;
  const bundle=await build({stdin:{contents:code,resolveDir:process.cwd(),sourcefile:'fixture.ts'},bundle:true,write:false,platform:'browser',format:'esm'});
  const bindings:any={SYNC_ENABLED:'true',SYNC_PROFILE:JSON.stringify(f.config),SYNC_KEY_VERSION:'v1',SYNC_ENVELOPE_KEY:Buffer.alloc(32,7).toString('base64')};
  let outbound=0;const options=()=>({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,bindings,durableObjects:{SYNC_OBJECT:{className:'Fixture',useSQLite:true}},durableObjectsPersist:dir,outboundService:()=>{outbound++;throw Error('No outbound');}});
  mf=new Miniflare(options());let ns=await mf.getDurableObjectNamespace('SYNC_OBJECT');const objectId=ns.idFromName('fixture').toString();
  f.context.objectId=objectId;const plan=await prepareSourceReadRecoveryPlan(f.storage,f.profile,f.context);f.setNow(f.now+86400001);
  await executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:plan.planDigest,authorizationReference:'CF_failed_fixture'},{fetch:async()=>new Response('{}',{status:403}),now:()=>f.now,dependencies:f.deps});
  bindings.SOURCE_RETRY_CONTROL=JSON.stringify({objectId,profileFingerprint:f.profile.fingerprint,failedPlanDigest:plan.planDigest,authorizationReference:'CF_worker_retry',expiresAt:Date.now()+60000});
  await mf.setOptions(options());ns=await mf.getDurableObjectNamespace('SYNC_OBJECT');
  const tables=(f.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all() as any[]).map(t=>({...t,rows:f.db.prepare(`SELECT * FROM ${t.name}`).all()}));
  let stub=ns.get(ns.idFromString(objectId));assert.equal((await stub.fetch('http://fixture/setup',{method:'POST',body:JSON.stringify({tables,kv:[...f.kv]})})).status,200);
  assert.equal((await mf.dispatchFetch('http://fixture/authorize-failed-source',{method:'POST'})).status,404);
  assert.equal((await stub.fetch('http://fixture/authorize-failed-source',{method:'POST'})).status,200);
  const first=await(await stub.fetch('http://fixture/inspect')).json() as any;assert.equal(first.wake.phase,'ready');assert.equal(first.alarm,first.wake.dueAt);assert.equal(first.audits.length,1);
  await mf.dispose();mf=new Miniflare(options());ns=await mf.getDurableObjectNamespace('SYNC_OBJECT');stub=ns.get(ns.idFromString(objectId));
  assert.equal((await stub.fetch('http://fixture/authorize-failed-source',{method:'POST'})).status,200);
  const second=await(await stub.fetch('http://fixture/inspect')).json() as any;assert.deepEqual(second,first);assert.equal(outbound,0);
 }finally{await mf?.dispose();f.close();await fs.rm(dir,{recursive:true,force:true});}
});
test('recovery refuses refresh, Notion, observation, wrong revision and armed alarm before claim',async()=>{
 for(const mode of ['refresh','notion','observation','revision','alarm']){const f=await fixture();try{
 if(mode==='refresh'||mode==='notion'){const j=raw(f,'configured_compact_journal_v3');if(mode==='refresh')j.active.plan[0].kind='refresh';else j.active.plan[0].targetId='CF_assignment';f.db.prepare('UPDATE configured_compact_journal_v3 SET document=?').run(JSON.stringify(j));}
 if(mode==='observation'||mode==='revision'){const s=raw(f,'configured_runtime_v1');if(mode==='observation')s.source.phase='observations';else s.source.revision++;f.db.prepare('UPDATE configured_runtime_v1 SET document=?').run(JSON.stringify(s));}
 if(mode==='alarm')f.storage.getAlarm=async()=>123;
 await assert.rejects(prepareSourceReadRecoveryPlan(f.storage,f.profile,f.context));assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='source_list_read_recovery_v1'").get(),undefined);
 }finally{f.close();}}
});
test('failed/expired-horizon GET stays blocked without refresh; lost claim acknowledgment dispatches nothing',async()=>{
 for(const mode of ['401','network','claim-sync']){const f=await fixture();try{let calls=0;f.setNow(f.now+86400001);if(mode==='claim-sync')f.failSync();
 const invoke=()=>executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_test_failure'},{fetch:async()=>{calls++;if(mode==='network')throw Error('SECRET');return new Response('{}',{status:401});},now:()=>f.now,dependencies:f.deps});
 if(mode==='claim-sync')await assert.rejects(invoke());else{const result=await invoke();assert.equal(result.phase,'failed');const receipt=JSON.parse((f.db.prepare("SELECT document FROM source_list_read_recovery_v1 WHERE name='result'").get() as any).document);assert.equal(receipt.horizonExpired,true);assert.equal(JSON.stringify(receipt).includes('SECRET'),false);}
 assert.equal(calls,mode==='claim-sync'?0:1);assert.equal((await f.auth.inspect()).generation,0);assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'uncertain');await assert.rejects(invoke());
 }finally{f.close();}}
});
test('publish SQL rollback and lost final acknowledgment retain one-use evidence and prevent another GET',async()=>{
 for(const mode of ['sql','sync']){const f=await fixture();try{let calls=0,syncs=0;const exec=f.storage.sql.exec.bind(f.storage.sql),sync=f.storage.sync;
 if(mode==='sql')f.storage.sql.exec=(q,...v)=>{if(q.startsWith('UPDATE configured_compact_coordinator_v3'))throw Error('publish rollback');return exec(q,...v);};
 else f.storage.sync=async()=>{if(++syncs===4)throw Error('final ack unknown');await sync();};
 const invoke=()=>executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_test_atomic'},{fetch:async()=>{calls++;return Response.json([assignment]);},now:()=>f.now,dependencies:f.deps});
 await assert.rejects(invoke());assert.equal(calls,1);assert.equal(raw(f,'configured_canonical_cycle_v1').revision,f.plan.sourceRevision+2);
 assert.equal(raw(f,'configured_compact_coordinator_v3').phase,mode==='sql'?'uncertain':'ready');await assert.rejects(invoke());assert.equal(calls,1);
 }finally{f.close();}}
});
test('authorization expiration before claim or after GET never publishes readiness',async()=>{
 for(const when of ['before','after']){const f=await fixture();try{let valid=when!=='before',calls=0;
 await assert.rejects(executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_test_expiry'},{assertAuthorized:()=>{if(!valid)throw Error('expired authorization');},fetch:async()=>{calls++;valid=false;return Response.json([assignment]);},now:()=>f.now,dependencies:f.deps}));
 assert.equal(calls,when==='before'?0:1);assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'uncertain');assert.equal(raw(f,'configured_runtime_v1').revision,f.plan.runtimeRevision);
 if(when==='after'){assert.equal(raw(f,'configured_canonical_cycle_v1').revision,f.plan.sourceRevision+2);assert.ok(f.db.prepare("SELECT document FROM source_list_read_recovery_v1 WHERE name='claim'").get());assert.equal(f.db.prepare("SELECT document FROM source_list_read_recovery_v1 WHERE name='result'").get(),undefined);}
 else assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='source_list_read_recovery_v1'").get(),undefined);
 }finally{f.close();}}
});
test('concurrent recovery calls mint one GET authority and keep an immutable original claim',async()=>{
 const f=await fixture();try{let calls=0;
 const invoke=()=>executeSourceReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_test_concurrent'},{fetch:async()=>{calls++;return Response.json([assignment]);},now:()=>f.now,dependencies:f.deps});
 const results=await Promise.allSettled([invoke(),invoke()]);assert.equal(calls,1);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM source_list_read_recovery_v1 WHERE name='claim'").get() as {n:number}).n,1);
 }finally{f.close();}
});
