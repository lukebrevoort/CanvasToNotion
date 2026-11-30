import test from 'node:test';
import assert from 'node:assert/strict';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {prepareInitialIdentityRecoveryPlan} from '../src/cloudflare/initial-identity-recovery-plan.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';

async function blocked(){
 const f=await historicalFixture({initialize:true});
 const initialized=await exportCanonicalState(f.db,f.profile);
 f.kv.set('private-provisioning-claim-v1',{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'complete',initializedDigest:initialized.digest});
 f.kv.set('private-activation-claim-v1',{nonce:'c'.repeat(64),digest:f.snapshot.digest,phase:'claimed'});
 const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(f.storage,f.profile,key,'v1');let calls=0,arms=0;
 const runtime=new ConfiguredSyncRuntime(f.storage,f.profile,{now:()=>new Date(f.now).toISOString(),randomUUID:()=>crypto.randomUUID()},auth,{fetch:async()=>{calls++;throw Error('Synthetic interrupted GET; no network');},requestBudget:50,operationTimeoutMs:20000},()=>f.now);
 await assert.rejects(runtime.alarm({setAlarm:async()=>{arms++;}}));
 assert.equal(calls,1);assert.equal(arms,1);
 const context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan,keyVersion:'v1'};
 return {...f,storage:{...f.storage,getAlarm:async()=>null},context,initialized,get calls(){return calls;},get writes(){return f.writes;},get syncs(){return f.syncs;}};
}
test('initial GET planner pins actual uncertain owner state without writes, reads, refresh or acknowledgment',async()=>{
 const f=await blocked();try{
  const before=f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),runs=f.db.prepare('SELECT * FROM sync_runs ORDER BY id').all(),writes=f.writes,syncs=f.syncs;
  const p=await prepareInitialIdentityRecoveryPlan(f.storage,f.profile,f.context);
  assert.equal(p.authority,'read-only-plan');assert.equal(p.originalOutcome,'unresolved');assert.equal(p.runId,45);
  assert.deepEqual(p.request,{method:'GET',url:f.profile.canvasOrigin+'/api/v1/users/self'});
  assert.equal(p.initializedDigest,f.initialized.digest);assert.equal(p.evidenceDigests.canonical,f.initialized.digest);
  assert.deepEqual(await prepareInitialIdentityRecoveryPlan(f.storage,f.profile,f.context),p);
  assert.ok(Object.isFrozen(p)&&Object.isFrozen(p.request)&&Object.isFrozen(p.evidenceDigests));
  assert.equal(f.calls,1);assert.equal(f.writes,writes);assert.equal(f.syncs,syncs);
  assert.deepEqual(f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),before);assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs ORDER BY id').all(),runs);
  assert.equal(JSON.stringify(p).includes('fake-'),false);assert.equal(JSON.stringify(p).includes('preserved synthetic evidence'),false);
 }finally{f.close();}
});
test('planner refuses refresh, different stages, advanced state, acknowledgments and credential generations',async()=>{
 const cases:[string,(x:any)=>void][]=[
  ['configured_compact_journal_v3',j=>j.active.plan[0].kind='refresh'],
  ['configured_compact_journal_v3',j=>j.active.plan[0].targetId='CF_assignment'],
  ['configured_compact_journal_v3',j=>j.active.outcomes[0]={status:'succeeded',receipt:{receiptId:'CF_untrusted'}}],
  ['configured_compact_journal_v3',j=>j.active.plan[0].requestDigest='f'.repeat(64)],
  ['configured_compact_coordinator_v3',g=>g.active.nextCursorId='CF_runtime_2'],
  ['configured_compact_coordinator_v3',g=>g.phase='running'],
  ['configured_wake_v1',w=>w.phase='ready'],
  ['configured_runtime_v1',s=>s.cycle=1],
  ['configured_runtime_v1',s=>s.source.assignmentsSeen=1],
  ['configured_canonical_cycle_v1',s=>s.phase='courses'],
  ['configured_canonical_cycle_v1',s=>s.revision=2],
  ['configured_credentials_v1',a=>a.phase='refreshing'],
  ['configured_credentials_v1',a=>a.generation=1],
 ];
 for(const [table,mutate]of cases){const f=await blocked();try{
  const value=JSON.parse((f.db.prepare(`SELECT document FROM ${table}`).get() as any).document);mutate(value);f.db.prepare(`UPDATE ${table} SET document=?`).run(JSON.stringify(value));
  await assert.rejects(prepareInitialIdentityRecoveryPlan(f.storage,f.profile,f.context),table);
 }finally{f.close();}}
});
test('planner refuses canonical drift, wrong import/claim binding, armed alarm and missing history',async()=>{
 const f=await blocked();try{
  await assert.rejects(prepareInitialIdentityRecoveryPlan({...f.storage,getAlarm:async()=>123},f.profile,f.context));
  await assert.rejects(prepareInitialIdentityRecoveryPlan(f.storage,f.profile,{...f.context,snapshotDigest:'f'.repeat(64)}));
  await assert.rejects(prepareInitialIdentityRecoveryPlan(f.storage,f.profile,{...f.context,historicalDisposition:undefined}));
  f.db.prepare("UPDATE meta SET value='changed' WHERE key='preserved'").run();
  await assert.rejects(prepareInitialIdentityRecoveryPlan(f.storage,f.profile,f.context));
  f.db.prepare("UPDATE meta SET value='unchanged' WHERE key='preserved'").run();
  f.kv.set('private-provisioning-claim-v1',{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'claimed'});
  await assert.rejects(prepareInitialIdentityRecoveryPlan(f.storage,f.profile,f.context));
 }finally{f.close();}
});
test('planner refuses state changes across asynchronous readback, leaving changed evidence untouched',async()=>{
 const f=await blocked();try{
  let reads=0;const storage={...f.storage,getAlarm:async()=>{if(++reads===2){const s=JSON.parse((f.db.prepare('SELECT document FROM configured_runtime_v1').get() as any).document);s.revision++;f.db.prepare('UPDATE configured_runtime_v1 SET document=?').run(JSON.stringify(s));}return null;}};
  await assert.rejects(prepareInitialIdentityRecoveryPlan(storage,f.profile,f.context));
  assert.equal(JSON.parse((f.db.prepare('SELECT document FROM configured_runtime_v1').get() as any).document).revision,1);
 }finally{f.close();}
});
