import test from 'node:test';import assert from 'node:assert/strict';import Database from 'better-sqlite3';
import {createStore} from '../src/store/core.js';import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {exportCanonicalState,CanonicalStateImporter} from '../src/cloudflare/canonical-transfer.js';
import {installHistoricalDisposition,assertNoUnclassifiedRunning,validateHistoricalDisposition,validateDispositionSnapshot,type HistoricalDisposition} from '../src/cloudflare/historical-disposition.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';
import {configuredHttp} from './fixtures/configured-http.js';import type {DurableSqlStorage} from '../src/cloudflare/sqlite-storage.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
async function fixture(){
 const source=new Database(':memory:'),db=new Database(':memory:');let failSync=false,now=Date.parse('2026-11-04T13:00:00.000Z');
 const deps={now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()};createStore(source,deps);createStore(db,deps);
 source.prepare('INSERT INTO sync_runs(id,started_at,status,courses_seen,assignments_seen,changes_pushed,error) VALUES(?,?,?,?,?,?,?)').run(43,'2026-11-03T00:00:00.000Z','running',3,4,2,'synthetic unresolved');
 source.prepare('INSERT INTO sync_runs(id,started_at,finished_at,status,courses_seen,assignments_seen,changes_pushed) VALUES(?,?,?,?,?,?,?)').run(44,'2026-11-03T01:00:00.000Z','2026-11-03T01:10:00.000Z','ok',3,4,2);
 const storage:DurableSqlStorage={sql:{exec(q,...v){if(q.includes('CREATE TABLE')&&q.trim().split(';').filter(Boolean).length>1){db.exec(q);return {toArray:()=>[]};}const s=db.prepare(q);const rows=s.reader?s.all(...v):(s.run(...v),[]);return {toArray:()=>rows as any};}},transactionSync:f=>db.transaction(f)(),sync:async()=>{if(failSync)throw Error('Synthetic sync failed');}};
 const profile=await createRuntimeProfile({deploymentId:'independent-historical-review',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)});
 const transfer=await exportCanonicalState(source,profile);await new CanonicalStateImporter(storage,profile).import(transfer.document,transfer.digest);source.close();
 const context={profileFingerprint:profile.fingerprint,snapshotDigest:transfer.digest,cutoverReference:'CF_synthetic_cutover'};
 const plan:HistoricalDisposition={version:1,...context,decision:'exclude-exact-imported-history-from-new-writer',decidedAt:'2026-11-04T12:00:00.000Z',authorizationReference:'CF_synthetic_authorization',notionCredentialRevocationReference:'CF_synthetic_revoked_401',oldExecutorTermination:'unproven',oldRemoteEffects:'unresolved',residualCanvasAccess:'accepted-unproven',originalRuns:db.prepare('SELECT * FROM sync_runs WHERE id=43').all() as any};
 return {db,storage,profile,transfer,context,plan,deps,setFail:()=>{failSync=true;},setNow:(v:number)=>{now=v;},now:()=>now};
}
test('reviewer: install preserves canonical bytes, requires explicit expected plan, and cannot repeat',async()=>{const f=await fixture();try{
 const before=await exportCanonicalState(f.db,f.profile);assert.throws(()=>assertNoUnclassifiedRunning(f.db,f.profile));assert.deepEqual(validateDispositionSnapshot(f.transfer.document,f.context,f.plan),f.plan);
 await installHistoricalDisposition(f.storage,f.profile,f.plan,f.context);assert.deepEqual(await exportCanonicalState(f.db,f.profile),before);assert.doesNotThrow(()=>assertNoUnclassifiedRunning(f.db,f.profile,f.plan));assert.throws(()=>assertNoUnclassifiedRunning(f.db,f.profile));await assert.rejects(installHistoricalDisposition(f.storage,f.profile,f.plan,f.context));
}finally{f.db.close();}});
test('reviewer: changed original fields and unlisted or active historic rows fail closed',async()=>{const f=await fixture();try{
 await installHistoricalDisposition(f.storage,f.profile,f.plan,f.context);
 const changes={started_at:'2026-11-03T00:00:01.000Z',finished_at:'2026-11-03T01:00:00.000Z',status:'ok',courses_seen:4,assignments_seen:5,changes_pushed:3,error:'different synthetic error'};
 for(const [key,value] of Object.entries(changes)){f.db.prepare(`UPDATE sync_runs SET ${key}=? WHERE id=43`).run(value);assert.throws(()=>assertNoUnclassifiedRunning(f.db,f.profile,f.plan),key);f.db.prepare(`UPDATE sync_runs SET ${key}=? WHERE id=43`).run((f.plan.originalRuns[0] as any)[key]);}
 assert.throws(()=>assertNoUnclassifiedRunning(f.db,f.profile,f.plan,43));f.db.prepare('INSERT INTO sync_runs(id,started_at) VALUES(45,?)').run(f.deps.now());assert.throws(()=>assertNoUnclassifiedRunning(f.db,f.profile,f.plan));assert.doesNotThrow(()=>assertNoUnclassifiedRunning(f.db,f.profile,f.plan,45));f.db.prepare('INSERT INTO sync_runs(id,started_at) VALUES(46,?)').run(f.deps.now());assert.throws(()=>assertNoUnclassifiedRunning(f.db,f.profile,f.plan,45));
}finally{f.db.close();}});
test('reviewer: evidence, binding, uncertainty and chronology are mandatory',async()=>{const f=await fixture();try{
 for(const key of ['authorizationReference','notionCredentialRevocationReference','oldExecutorTermination','oldRemoteEffects','residualCanvasAccess']){const p:any=structuredClone(f.plan);delete p[key];assert.throws(()=>validateHistoricalDisposition(p,f.context),key);}
 for(const mutate of [(p:any)=>p.profileFingerprint='f'.repeat(64),(p:any)=>p.snapshotDigest='f'.repeat(64),(p:any)=>p.cutoverReference='CF_other',(p:any)=>p.oldExecutorTermination='proven',(p:any)=>p.oldRemoteEffects='resolved',(p:any)=>p.residualCanvasAccess='revoked',(p:any)=>p.decidedAt='2026-11-02T00:00:00.000Z',(p:any)=>p.originalRuns.push(p.originalRuns[0]),(p:any)=>p.originalRuns[0].status='error']){const p=structuredClone(f.plan);mutate(p);assert.throws(()=>validateHistoricalDisposition(p,f.context));}
 const cloned=validateHistoricalDisposition(f.plan,f.context);f.plan.originalRuns[0]!.error='mutated';assert.notEqual(cloned.originalRuns[0]!.error,f.plan.originalRuns[0]!.error);
}finally{f.db.close();}});
test('reviewer: latest and unlisted unfinished imports remain blocked',async()=>{const f=await fixture();try{
 for(const fn of [(rows:any[])=>rows.pop(),(rows:any[])=>rows[1][3]='error',(rows:any[])=>rows[1][2]='2026-11-05T00:00:00.000Z',(rows:any[])=>rows.push([45,'2026-11-04T11:00:00.000Z',null,'running',0,0,0,null])]){const d=JSON.parse(f.transfer.document);fn(d.tables.find((t:any)=>t.name==='sync_runs').rows);assert.throws(()=>validateDispositionSnapshot(JSON.stringify(d),f.context,f.plan));}assert.throws(()=>validateDispositionSnapshot(f.transfer.document,f.context));
}finally{f.db.close();}});
test('reviewer: lost durable sync keeps receipt and poisons retry without editing history',async()=>{const f=await fixture();try{
 f.setFail();await assert.rejects(installHistoricalDisposition(f.storage,f.profile,f.plan,f.context));assert.equal((f.db.prepare('SELECT count(*) n FROM configured_historical_disposition_v1').get() as any).n,1);await assert.rejects(installHistoricalDisposition(f.storage,f.profile,f.plan,f.context));assert.deepEqual(await exportCanonicalState(f.db,f.profile),f.transfer);
}finally{f.db.close();}});
test('reviewer: receipt and import-identity tampering block admission',async()=>{const f=await fixture();try{
 await installHistoricalDisposition(f.storage,f.profile,f.plan,f.context);f.db.prepare('UPDATE configured_historical_disposition_v1 SET document=?').run(JSON.stringify({...f.plan,authorizationReference:'CF_changed'}));assert.throws(()=>assertNoUnclassifiedRunning(f.db,f.profile,f.plan));f.db.prepare('UPDATE configured_historical_disposition_v1 SET document=?').run(JSON.stringify(f.plan));const r=JSON.parse((f.db.prepare('SELECT document FROM canonical_import_v1').get() as any).document);r.digest='f'.repeat(64);f.db.prepare('UPDATE canonical_import_v1 SET document=?').run(JSON.stringify(r));assert.throws(()=>assertNoUnclassifiedRunning(f.db,f.profile,f.plan));
}finally{f.db.close();}});
test('reviewer: two mocked configured cycles preserve old running row across restarts',async()=>{const f=await fixture();try{
 const original=f.db.prepare('SELECT * FROM sync_runs WHERE id=43').get(),key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(f.storage,f.profile,key,'v1');await auth.initialize({canvasAccessToken:'fake-canvas',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:f.now()+86400000,notionAccessToken:'fake-notion'});
 const http=configuredHttp(f.profile,'empty'),owner=()=>new ConfiguredSyncRuntime(f.storage,f.profile,f.deps,auth,{fetch:http.fetch,requestBudget:50,operationTimeoutMs:20000},f.now);let runtime=owner();await runtime.initialize(f.transfer.digest,f.context.cutoverReference,f.plan);
 await assert.rejects(runtime.inspectInitial(f.transfer.digest,f.context.cutoverReference));
 await assert.rejects(runtime.inspectInitial(f.transfer.digest,f.context.cutoverReference,{...f.plan,authorizationReference:'CF_wrong'}));
 await runtime.inspectInitial(f.transfer.digest,f.context.cutoverReference,f.plan);
 let arms=0;const alarms={setAlarm:async()=>{arms++;}};
 await assert.rejects(runtime.armInitial(f.transfer.digest,f.context.cutoverReference,alarms,Number.MAX_SAFE_INTEGER));
 await assert.rejects(runtime.armInitial(f.transfer.digest,f.context.cutoverReference,alarms,Number.MAX_SAFE_INTEGER,{...f.plan,authorizationReference:'CF_wrong'}));
 assert.equal(arms,0);await runtime.armInitial(f.transfer.digest,f.context.cutoverReference,alarms,Number.MAX_SAFE_INTEGER,f.plan);assert.equal(arms,1);

 for(let n=0;n<30&&(await runtime.inspect()).state.cycle<2;n++){f.setNow((await runtime.inspect()).wake!.dueAt);await runtime.alarm({setAlarm:async()=>{}});runtime=owner();}
 assert.equal((await runtime.inspect()).state.cycle,2);assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs WHERE id=43').get(),original);assert.deepEqual(f.db.prepare('SELECT id,status FROM sync_runs ORDER BY id').all(),[{id:43,status:'running'},{id:44,status:'ok'},{id:45,status:'ok'},{id:46,status:'ok'},{id:47,status:'running'}]);assert.equal((await runtime.inspect()).state.source.since,(f.db.prepare('SELECT started_at FROM sync_runs WHERE id=46').get() as any).started_at);
 const wake=(await runtime.inspect()).wake!;f.db.prepare('UPDATE sync_runs SET changes_pushed=99 WHERE id=43').run();const calls=http.calls.length;f.setNow(wake.dueAt);await assert.rejects(runtime.alarm({setAlarm:async()=>{}}));assert.equal(http.calls.length,calls);
}finally{f.db.close();}});
test('reviewer: contradictory successful anchor cannot excuse historical running rows',async()=>{const f=await fixture();try{
 for(const mutate of [(row:any[])=>row[7]='synthetic error on supposedly successful run',(row:any[])=>row[2]='2026-11-02T23:00:00.000Z']){
  const d=JSON.parse(f.transfer.document);mutate(d.tables.find((t:any)=>t.name==='sync_runs').rows[1]);
  assert.throws(()=>validateDispositionSnapshot(JSON.stringify(d),f.context,f.plan));
 }
}finally{f.db.close();}});
test('reviewer: higher-ID successful anchor must not predate excluded run starts',async()=>{const f=await fixture();try{
 const d=JSON.parse(f.transfer.document),rows=d.tables.find((t:any)=>t.name==='sync_runs').rows;
 rows[1][1]='2026-11-02T00:00:00.000Z';rows[1][2]='2026-11-02T00:05:00.000Z';
 assert.throws(()=>validateDispositionSnapshot(JSON.stringify(d),f.context,f.plan));
 f.db.prepare('UPDATE sync_runs SET started_at=?,finished_at=? WHERE id=44').run(rows[1][1],rows[1][2]);
 await assert.rejects(installHistoricalDisposition(f.storage,f.profile,f.plan,f.context));
 assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='configured_historical_disposition_v1'").get(),undefined);
}finally{f.db.close();}});
test('legacy successful anchor allows exact empty error without rewriting history',async()=>{const f=await fixture();try{
 const d=JSON.parse(f.transfer.document);d.tables.find((t:any)=>t.name==='sync_runs').rows[1][7]='';
 assert.deepEqual(validateDispositionSnapshot(JSON.stringify(d),f.context,f.plan),f.plan);
 f.db.prepare("UPDATE sync_runs SET error='' WHERE id=44").run();
 const before=await exportCanonicalState(f.db,f.profile);
 await installHistoricalDisposition(f.storage,f.profile,f.plan,f.context);
 assert.deepEqual(await exportCanonicalState(f.db,f.profile),before);
 for(const error of [' ','error']){d.tables.find((t:any)=>t.name==='sync_runs').rows[1][7]=error;assert.throws(()=>validateDispositionSnapshot(JSON.stringify(d),f.context,f.plan));}
}finally{f.db.close();}});
