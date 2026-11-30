import test from 'node:test';
import assert from 'node:assert/strict';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {assertNoUnclassifiedRunning,validateDispositionSnapshot,validateHistoricalDisposition,installHistoricalDisposition} from '../src/cloudflare/historical-disposition.js';
import {PrivateProvisioner,provisionManifest} from '../src/cloudflare/private-provisioning.js';
test('original run43 stays exactly unresolved through initialization, restart and two new cycles',async()=>{
 const f=await historicalFixture({initialize:true});try{
  assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs WHERE id=43').get(),f.original);
  assert.equal((await f.runtime.inspect()).state.source.since,'2026-11-04T01:00:00.000Z');
  for(let i=0;i<30&&(await f.runtime.inspect()).state.cycle<2;i++){await f.advance();f.restart();}
  assert.equal((await f.runtime.inspect()).state.cycle,2);
  assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs WHERE id=43').get(),f.original);
  assert.deepEqual(f.db.prepare('SELECT id,status FROM sync_runs ORDER BY id').all(),[{id:43,status:'running'},{id:44,status:'ok'},{id:45,status:'ok'},{id:46,status:'ok'},{id:47,status:'running'}]);
  assert.deepEqual(f.db.prepare('SELECT * FROM pending_assignment_projections').all(),f.source.prepare('SELECT * FROM pending_assignment_projections').all());
  assert.deepEqual(f.db.prepare('SELECT * FROM meta').all(),f.source.prepare('SELECT * FROM meta').all());
 }finally{f.close();}
});
test('no disposition and all omitted/changed bindings fail before creating source run',async()=>{
 const f=await historicalFixture();try{
  await assert.rejects(f.runtime.initialize(f.snapshot.digest,f.plan.cutoverReference));
  for(const field of Object.keys(f.plan)){const changed:any=structuredClone(f.plan);delete changed[field];assert.throws(()=>validateHistoricalDisposition(changed,f.plan));}
  for(const patch of [{snapshotDigest:'f'.repeat(64)},{profileFingerprint:'f'.repeat(64)},{cutoverReference:'CF_wrong'},{oldExecutorTermination:'terminated'},{oldRemoteEffects:'settled'},{residualCanvasAccess:'revoked'}])assert.throws(()=>validateHistoricalDisposition({...f.plan,...patch},f.plan));
  assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs').all(),f.source.prepare('SELECT * FROM sync_runs').all());
 }finally{f.close();}
});
test('historical receipt cannot reclassify a current/latest or unlisted running row',async()=>{
 const f=await historicalFixture();try{
  f.db.prepare("INSERT INTO sync_runs(id,started_at,status) VALUES(45,'2026-11-04T11:00:00.000Z','running')").run();
  await assert.rejects(installHistoricalDisposition(f.storage,f.profile,f.plan,f.plan));
  const extra=f.db.prepare('SELECT * FROM sync_runs WHERE id=45').get() as any;
  await assert.rejects(installHistoricalDisposition(f.storage,f.profile,{...f.plan,originalRuns:[f.original,extra]},f.plan));
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='configured_historical_disposition_v1'").get(),undefined);
 }finally{f.close();}
});
test('altered historical row, removed evidence and new competing run stop configured request admission',async()=>{
 for(const mutation of ["UPDATE sync_runs SET courses_seen=2 WHERE id=43","DELETE FROM configured_historical_disposition_v1","INSERT INTO sync_runs(id,started_at,status) VALUES(99,'2026-11-04T11:00:00.000Z','running')"]){
  const f=await historicalFixture({initialize:true});try{f.db.exec(mutation);const count=f.network.calls.length;await assert.rejects(f.advance());assert.equal(f.network.calls.length,count);}finally{f.close();}
 }
});
test('initial status/activation require exact disposition and remain read-only before explicit arm',async()=>{
 const f=await historicalFixture({initialize:true});try{
  const before=f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),rows=f.db.prepare('SELECT * FROM sync_runs').all();
  await assert.rejects(f.runtime.inspectInitial(f.snapshot.digest,f.plan.cutoverReference));
  await f.runtime.inspectInitial(f.snapshot.digest,f.plan.cutoverReference,f.plan);
  let arms=0;await assert.rejects(f.runtime.armInitial(f.snapshot.digest,f.plan.cutoverReference,{setAlarm:async()=>{arms++;}},f.now+60000));
  await f.runtime.armInitial(f.snapshot.digest,f.plan.cutoverReference,{setAlarm:async()=>{arms++;}},f.now+60000,f.plan);assert.equal(arms,1);
  assert.deepEqual(f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),before);assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs').all(),rows);assert.equal(f.network.calls.length,0);
 }finally{f.close();}
});
test('failed receipt durability never creates a source run and cannot reuse the receipt',async()=>{
 const f=await historicalFixture();try{f.failSync();await assert.rejects(f.runtime.initialize(f.snapshot.digest,f.plan.cutoverReference,f.plan));f.restart();await assert.rejects(f.runtime.initialize(f.snapshot.digest,f.plan.cutoverReference,f.plan));assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs').all(),f.source.prepare('SELECT * FROM sync_runs').all());assert.ok(f.db.prepare("SELECT name FROM sqlite_master WHERE name='configured_historical_disposition_v1'").get());}finally{f.close();}
});
test('private v1 preflight refuses unresolved import without consuming one-use claim; explicit v2 succeeds disabled',async()=>{
 const f=await historicalFixture({imported:false});try{
  const manifest={version:1,accountId:'a'.repeat(32),objectName:'test',objectId:'b'.repeat(64),profileFingerprint:f.profile.fingerprint,snapshotDigest:f.snapshot.digest,nonce:'c'.repeat(64),issuedAt:f.now,expiresAt:f.now+60000,cutoverReference:f.plan.cutoverReference};
  const env={SYNC_ENABLED:'false',SYNC_PROFILE:JSON.stringify(f.config),SYNC_ENVELOPE_KEY:Buffer.alloc(32,7).toString('base64'),SYNC_KEY_VERSION:'v1',PROVISION_OBJECT_NAME:'test',SYNC_ACCOUNT_ID:manifest.accountId,PROVISION_MANIFEST:JSON.stringify(manifest),PROVISION_CAPABILITY:'d'.repeat(64)};
  const request=()=>new Request('http://private/provision',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${env.PROVISION_CAPABILITY}`},body:JSON.stringify({nonce:manifest.nonce,document:f.snapshot.document,credentials:f.credentials})});
  const provisioner=()=>new PrivateProvisioner(f.storage,env,manifest.objectId,()=>f.now);
  assert.equal((await provisioner().run(request())).status,409);assert.equal(f.kv.size,0);assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().length,0);
  env.PROVISION_MANIFEST=JSON.stringify({...manifest,version:2,historicalDisposition:f.plan});
  assert.equal(provisionManifest(env,f.now).version,2);
  const response=await provisioner().run(request());assert.equal(response.status,200,await response.text());
  assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs WHERE id=43').get(),f.original);
  const before=f.writes,syncs=f.syncs;
  const status=await provisioner().run(new Request('http://private/status',{headers:{Authorization:`Bearer ${env.PROVISION_CAPABILITY}`}}));assert.equal(status.status,200,await status.text());assert.equal(f.writes,before);assert.equal(f.syncs,syncs);assert.equal(f.network.calls.length,0);
  assert.equal((await provisioner().run(request())).status,409);
 }finally{f.close();}
});
