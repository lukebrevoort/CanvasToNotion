import test from 'node:test';
import assert from 'node:assert/strict';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {configuredHttp} from './fixtures/configured-http.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';
import {prepareCourseReadRecoveryPlan,executeCourseReadRecovery,verifyCourseReadRecoveryResume} from '../src/cloudflare/course-read-recovery.js';
const raw=(f:any,t:string)=>JSON.parse(f.db.prepare(`SELECT document FROM ${t}`).get().document);
async function fixture(){
 const f=await historicalFixture({initialize:true}),initial=await exportCanonicalState(f.db,f.profile);
 f.kv.set('private-provisioning-claim-v1',{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'complete',initializedDigest:initial.digest});f.kv.set('private-activation-claim-v1',{nonce:'c'.repeat(64),digest:f.snapshot.digest,phase:'claimed'});
 const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(f.storage,f.profile,key,'v1'),network=configuredHttp(f.profile);let now=f.now;
 const deps={now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()};
 const runtime=new ConfiguredSyncRuntime(f.storage,f.profile,deps,auth,{fetch:async(input,init)=>{
 const u=new URL(String(input));if(u.origin===f.profile.canvasOrigin&&u.pathname==='/api/v1/courses')return Response.json([{id:7,name:'Course',course_code:'TEST',start_at:'2026-09-01T10:30:45Z',end_at:'2026-12-30T12:11:22Z'}]);
 const res=await network.fetch(input,init);if(u.pathname==='/v1/pages'&&init?.method==='POST')throw Error('synthetic lost create reply');return res;
 },requestBudget:50,operationTimeoutMs:20000},()=>now);
 for(let i=0;i<30;i++){const inspected=await runtime.inspect();now=inspected.wake!.dueAt;try{await runtime.alarm({setAlarm:async()=>{}});}catch{break;}}
 assert.equal(raw(f,'configured_runtime_v1').stage,'course');assert.equal(raw(f,'configured_compact_journal_v3').active.phase,'uncertain');assert.equal(Object.keys(network.pages).length,1);
 const storage=Object.assign(f.storage,{getAlarm:async()=>null as number|null}),context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan,keyVersion:'v1',expectedRunId:45,expectedRuntimeRevision:raw(f,'configured_runtime_v1').revision};
 const plan=await prepareCourseReadRecoveryPlan(storage,f.profile,context);
 return {...f,storage,context,auth,plan,deps,network,get now(){return now;},setNow(n:number){now=n;}};
}
const execute=(f:Awaited<ReturnType<typeof fixture>>,fetch:typeof globalThis.fetch=f.network.fetch,assertAuthorized?:()=>void)=>executeCourseReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_test_course_reconcile'},{fetch,now:()=>f.now,assertAuthorized});
test('read-only course proof reconciles lost create response with minute dates and continues coverage without replay',async()=>{
 const f=await fixture();try{
 const canonical=await exportCanonicalState(f.db,f.profile),start=f.network.calls.length,result=await execute(f);assert.equal(result.phase,'reconciled');
 const calls=f.network.calls.slice(start);assert.equal(calls.length,4);assert.ok(calls.every(c=>c.method==='GET'||c.method==='POST'&&c.path.endsWith('/query')));
 assert.deepEqual(await exportCanonicalState(f.db,f.profile),canonical);assert.equal(raw(f,'configured_runtime_v1').stage,'coverage');
 const proof=JSON.parse((f.db.prepare("SELECT document FROM course_read_recovery_v1 WHERE name='proof'").get() as any).document);assert.equal(proof.phase,'verified');assert.equal(proof.originalOutcome,'unresolved');
 if(result.phase!=='reconciled')throw Error('expected result');
 const resume=await verifyCourseReadRecoveryResume(f.storage,f.profile,f.context,{planDigest:f.plan.planDigest,auditDigest:result.auditDigest});assert.equal(resume.dueAt,raw(f,'configured_wake_v1').dueAt);
 await assert.rejects(execute(f));assert.equal(f.network.calls.length,start+4);
 f.setNow(resume.dueAt);const runtime=new ConfiguredSyncRuntime(f.storage,f.profile,f.deps,f.auth,{fetch:f.network.fetch,requestBudget:50,operationTimeoutMs:20000},()=>f.now);await runtime.alarm({setAlarm:async()=>{}});assert.equal(raw(f,'configured_runtime_v1').stage,'assignment');
 await assert.rejects(verifyCourseReadRecoveryResume(f.storage,f.profile,f.context,{planDigest:f.plan.planDigest,auditDigest:result.auditDigest}));
 }finally{f.close();}
});
test('missing, duplicate, wrong property/date, or canonical drift never acknowledges uncertain course',async()=>{
 for(const mode of ['missing','duplicate','property','date','canonical']){const f=await fixture();try{
 const page=Object.values(f.network.pages)[0]!;if(mode==='missing')delete f.network.pages[page.id];if(mode==='duplicate')f.network.pages['00000000-0000-4000-8000-000000009999']={...page,id:'00000000-0000-4000-8000-000000009999'};
 if(mode==='property')page.properties.Name.title[0].text.content='Wrong';if(mode==='date')page.properties.Start.date.start='2026-09-01T10:31:00Z';
 if(mode==='canonical')f.db.prepare("UPDATE courses SET name='drift' WHERE canvas_id=7").run();
 if(mode==='canonical')await assert.rejects(execute(f));else assert.equal((await execute(f)).phase,'failed');
 assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'uncertain');assert.equal(raw(f,'configured_runtime_v1').courses.length,0);
 }finally{f.close();}}
});
test('authorization expiry after fresh proof preserves proof and old intent without publishing; claim ack failure reads nothing',async()=>{
 for(const mode of ['expiry','claim-sync']){const f=await fixture();try{let calls=0,valid=true;if(mode==='claim-sync')f.failSync();
 await assert.rejects(execute(f,async(input,init)=>{const response=await f.network.fetch(input,init);if(++calls===4)valid=false;return response;},()=>{if(!valid)throw Error('expired');}));
 assert.equal(calls,mode==='claim-sync'?0:4);assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'uncertain');
 if(mode==='expiry')assert.equal(JSON.parse((f.db.prepare("SELECT document FROM course_read_recovery_v1 WHERE name='proof'").get() as any).document).phase,'verified');
 await assert.rejects(execute(f));
 }finally{f.close();}}
});
test('publication rollback and lost acknowledgment preserve immutable proof and block replay',async()=>{
 for(const mode of ['sql','sync']){const f=await fixture();try{const before=raw(f,'configured_runtime_v1'),exec=f.storage.sql.exec.bind(f.storage.sql),sync=f.storage.sync;let syncs=0;
 if(mode==='sql')f.storage.sql.exec=(q,...v)=>{if(q.startsWith('UPDATE configured_compact_coordinator_v3'))throw Error('publication fault');return exec(q,...v);};
 else f.storage.sync=async()=>{if(++syncs===3)throw Error('ack lost');await sync();};
 await assert.rejects(execute(f));const proof=JSON.parse((f.db.prepare("SELECT document FROM course_read_recovery_v1 WHERE name='proof'").get() as any).document);assert.equal(proof.phase,'verified');
 assert.equal(raw(f,'configured_compact_coordinator_v3').phase,mode==='sql'?'uncertain':'ready');if(mode==='sql')assert.deepEqual(raw(f,'configured_runtime_v1'),before);
 await assert.rejects(execute(f));
 }finally{f.close();}}
});
test('resume refuses changed context, checkpoint, canonical data, receipt or provisioning claim',async()=>{
 const f=await fixture();try{
 await assert.rejects(prepareCourseReadRecoveryPlan(f.storage,f.profile,{...f.context,expectedRunId:46}));await assert.rejects(prepareCourseReadRecoveryPlan(f.storage,f.profile,{...f.context,expectedRuntimeRevision:f.context.expectedRuntimeRevision+1}));
 const result=await execute(f);if(result.phase!=='reconciled')throw Error('expected reconciliation');const input={planDigest:f.plan.planDigest,auditDigest:result.auditDigest};
 for(const context of [{...f.context,expectedRunId:46},{...f.context,snapshotDigest:'f'.repeat(64)},{...f.context,expectedRuntimeRevision:999}])await assert.rejects(verifyCourseReadRecoveryResume(f.storage,f.profile,context,input));
 const wake=raw(f,'configured_wake_v1');f.db.prepare('UPDATE configured_wake_v1 SET document=?').run(JSON.stringify({...wake,dueAt:wake.dueAt+1}));await assert.rejects(verifyCourseReadRecoveryResume(f.storage,f.profile,f.context,input));f.db.prepare('UPDATE configured_wake_v1 SET document=?').run(JSON.stringify(wake));
 const course=f.db.prepare('SELECT name FROM courses WHERE canvas_id=7').get() as any;f.db.prepare("UPDATE courses SET name='drift' WHERE canvas_id=7").run();await assert.rejects(verifyCourseReadRecoveryResume(f.storage,f.profile,f.context,input));f.db.prepare('UPDATE courses SET name=? WHERE canvas_id=7').run(course.name);
 const provision=f.kv.get('private-provisioning-claim-v1');f.kv.set('private-provisioning-claim-v1',{...provision as any,phase:'changed'});await assert.rejects(verifyCourseReadRecoveryResume(f.storage,f.profile,f.context,input));f.kv.set('private-provisioning-claim-v1',provision);
 await verifyCourseReadRecoveryResume(f.storage,f.profile,f.context,input);
 }finally{f.close();}
});
