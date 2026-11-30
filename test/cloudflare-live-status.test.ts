import test from 'node:test';import assert from 'node:assert/strict';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {readLiveStatus,liveStatusCheckpoint,liveStatusPhases} from '../src/cloudflare/live-status.js';
import {CompactConfiguredJournal,configuredJournalBinding,configuredTriggerId} from '../src/cloudflare/compact-journal.js';
import {DurableSqlConfiguredStorage} from '../src/cloudflare/compact-sqlite-storage.js';
import {recordSourceFailure} from '../src/cloudflare/source-failure-ledger.js';
import {liveStatusLocal} from '../src/cloudflare/live-status-local.js';
test('private live telemetry is readonly across two new cycles and excludes historical success/run43',async()=>{
 const f=await historicalFixture({initialize:true});try{
  let alarm:number|null=null;const storage={...f.storage,getAlarm:async()=>alarm};
  const context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan};
  let receipt=await readLiveStatus(storage,f.profile,context);assert.equal(receipt.latestCompletedNewRun,null);assert.equal(receipt.currentRun.id,45);assert.equal(receipt.completedNewCycles,0);
  for(let i=0;i<30&&(await f.runtime.inspect()).state.cycle<2;i++){await f.advance();f.restart();}
  const state=await f.runtime.inspect();alarm=state.wake!.dueAt;
  const before=f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),runs=f.db.prepare('SELECT * FROM sync_runs').all(),writes=f.writes,syncs=f.syncs,calls=f.network.calls.length;
  receipt=await readLiveStatus(storage,f.profile,context);assert.equal(receipt.completedNewCycles,2);assert.equal(receipt.latestCompletedNewRun!.id,46);assert.equal(receipt.currentRun.id,47);assert.equal(receipt.alarm,alarm);assert.equal(receipt.state,'ready');
  assert.equal(f.writes,writes);assert.equal(f.syncs,syncs);assert.equal(f.network.calls.length,calls);assert.deepEqual(f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),before);assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs').all(),runs);
  const raw=JSON.stringify(receipt);assert.ok(!raw.includes('synthetic historical course'));assert.ok(!raw.includes('original-revision'));assert.ok(!raw.includes('fake-'));
  const wake=JSON.parse((f.db.prepare('SELECT document FROM configured_wake_v1').get() as any).document);f.db.prepare('UPDATE configured_wake_v1 SET document=?').run(JSON.stringify({...wake,phase:'running'}));
  assert.equal((await readLiveStatus(storage,f.profile,context)).state,'in-progress-or-blocked');
  await assert.rejects(readLiveStatus(storage,f.profile,{...context,snapshotDigest:'f'.repeat(64)}));
 }finally{f.close();}
});
test('live helper permits only exact scalar counters and expected bindings',async()=>{
 const f=await historicalFixture({initialize:true});try{
  const expected={capability:'a'.repeat(64),objectId:'b'.repeat(64),profileFingerprint:f.profile.fingerprint,digest:f.snapshot.digest},input={async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(expected));}};
  const receipt=await readLiveStatus({...f.storage,getAlarm:async()=>null},f.profile,{objectId:expected.objectId,snapshotDigest:expected.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan});
  assert.deepEqual(await liveStatusLocal('http://127.0.0.1:8789',input,async(url,init)=>{assert.equal(String(url),'http://127.0.0.1:8789/live-status');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'error');return Response.json(receipt);}),receipt);
  for(const wrong of [{...receipt,secret:'do not expose'},{...receipt,currentRun:{...receipt.currentRun,error:'secret'}},{...receipt,digest:'f'.repeat(64)}])await assert.rejects(liveStatusLocal('http://127.0.0.1:8789',input,async()=>Response.json(wrong)));
 }finally{f.close();}
});
test('diagnostic is a fixed checkpoint, not persisted data or arbitrary exception text',async()=>{
 const f=await historicalFixture({initialize:true});try{
  const context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan};
  const source=JSON.parse((f.db.prepare('SELECT document FROM configured_canonical_cycle_v1').get() as any).document);source.status='reading';
  f.db.prepare('UPDATE configured_canonical_cycle_v1 SET document=?').run(JSON.stringify(source));const writes=f.writes,syncs=f.syncs;
  await assert.rejects(readLiveStatus({...f.storage,getAlarm:async()=>null},f.profile,context),e=>{assert.equal(liveStatusCheckpoint(e),'source-checkpoint');assert.ok(!String(e).includes('reading'));return true;});
  assert.equal(f.writes,writes);assert.equal(f.syncs,syncs);assert.equal(liveStatusCheckpoint(new Error('fake-secret')),undefined);
  await assert.rejects(readLiveStatus({...f.storage,sql:{exec(){throw Error('secret SQL payload');}},getAlarm:async()=>null},f.profile,context),e=>{assert.equal(liveStatusCheckpoint(e),'namespace');assert.ok(!String(e).includes('secret'));return true;});
 }finally{f.close();}
});
test('phase diagnostic exposes only enums/scalars and distinguishes generic source-write intent from refresh',async()=>{
 for(const refresh of [false,true]){const f=await historicalFixture({initialize:true});try{
  const source=JSON.parse((f.db.prepare('SELECT document FROM configured_canonical_cycle_v1').get() as any).document);source.status='reading';source.revision++;
  f.db.prepare('UPDATE configured_canonical_cycle_v1 SET document=?').run(JSON.stringify(source));
  const journal=new CompactConfiguredJournal(new DurableSqlConfiguredStorage(f.storage),f.profile);
  const handle=await journal.admit({...configuredJournalBinding(f.profile),expectedGeneration:0,triggerId:configuredTriggerId(f.profile,0),plan:[{kind:refresh?'refresh':'write',targetId:refresh?'CF_canvas_oauth':'CF_source',requestDigest:'a'.repeat(64)}]});
  await assert.rejects(journal.execute(handle,0,async()=>{throw Error('synthetic-secret-error');}));
  await recordSourceFailure(f.storage,f.profile,source,{requestsUsed:1,requestsCompleted:1,requestsActive:0,unresolved:true,firstFailure:{code:'response',operationKind:'read',httpStatusClass:4,httpStatus:403}},'provider-request');
  const writes=f.writes,syncs=f.syncs;
  await assert.rejects(readLiveStatus({...f.storage,getAlarm:async()=>123456},f.profile,{objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan}),error=>{
   const diagnostic=liveStatusPhases(error)!;assert.equal(liveStatusCheckpoint(error),'source-checkpoint');
   assert.deepEqual(diagnostic.journal.operations,[{kind:refresh?'refresh':'write',step:refresh?'canvas-refresh':'canvas-source',outcome:'uncertain'}]);
   assert.deepEqual(diagnostic.source.failure,refresh?undefined:{disposition:'blocked-requires-reconciliation',category:'provider-request',httpStatus:403});
   assert.equal(diagnostic.source.status,'reading');assert.equal(diagnostic.runtime.sourceStatus,'ready');assert.equal(diagnostic.source.revision,diagnostic.runtime.sourceRevision+1);
   const text=JSON.stringify(diagnostic);for(const secret of ['synthetic-secret-error','original-revision','synthetic historical course','fake-',f.profile.fingerprint,'a'.repeat(64)])assert.ok(!text.includes(secret));return true;
  });assert.equal(f.writes,writes);assert.equal(f.syncs,syncs);
  const original=JSON.parse((f.db.prepare('SELECT document FROM configured_compact_journal_v3').get() as any).document);
  for(const mutate of [(j:any)=>j.active.phase='secret-phase',(j:any)=>j.active.plan[0].kind='secret-kind',(j:any)=>j.active.outcomes[0].status='secret-status']){
   const corrupt=structuredClone(original);mutate(corrupt);f.db.prepare('UPDATE configured_compact_journal_v3 SET document=?').run(JSON.stringify(corrupt));
   await assert.rejects(readLiveStatus({...f.storage,getAlarm:async()=>123456},f.profile,{objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan}),error=>{assert.equal(liveStatusCheckpoint(error),'source-checkpoint');assert.equal(liveStatusPhases(error),undefined);return true;});
  }
 }finally{f.close();}}
});
