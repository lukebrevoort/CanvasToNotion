import test from 'node:test';
import {NOTES_HEADING} from '../src/notion/blocks.js';
import assert from 'node:assert/strict';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {configuredHttp} from './fixtures/configured-http.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';
import {prepareNewAssignmentReadRecoveryPlan,executeNewAssignmentReadRecovery,verifyNewAssignmentReadRecoveryResume} from '../src/cloudflare/new-assignment-read-recovery.js';
const raw=(f:any,t:string)=>JSON.parse(f.db.prepare(`SELECT document FROM ${t}`).get().document);
async function fixture(){
 const f=await historicalFixture({initialize:true}),initial=await exportCanonicalState(f.db,f.profile);
 f.kv.set('private-provisioning-claim-v1',{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'complete',initializedDigest:initial.digest});f.kv.set('private-activation-claim-v1',{nonce:'c'.repeat(64),digest:f.snapshot.digest,phase:'claimed'});
 const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(f.storage,f.profile,key,'v1'),network=configuredHttp(f.profile);let now=f.now;
 const deps={now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()};
 const runtime=new ConfiguredSyncRuntime(f.storage,f.profile,deps,auth,{fetch:async(input,init)=>{
 const u=new URL(String(input));if(u.origin===f.profile.canvasOrigin&&u.pathname==='/api/v1/courses')return Response.json([{id:7,name:'Course',course_code:'TEST',start_at:'2026-09-01T10:30:45Z',end_at:'2026-12-30T12:11:22Z'}]);
 const res=await network.fetch(input,init);const id=u.pathname.split('/').at(-1)!;if(init?.method==='GET'&&u.pathname.startsWith('/v1/pages/')&&network.pages[id]?.properties.AssignmentID&&network.blocks[id]?.some((b:any)=>b.type==='heading_2'))return new Response('{}',{status:500});return res;
 },requestBudget:50,operationTimeoutMs:20000},()=>now);
 for(let i=0;i<30;i++){const inspected=await runtime.inspect();now=inspected.wake!.dueAt;try{await runtime.alarm({setAlarm:async()=>{}});}catch{break;}}
 assert.equal(raw(f,'configured_runtime_v1').stage,'assignment');assert.equal(raw(f,'configured_compact_journal_v3').active.phase,'uncertain');assert.equal(Object.keys(network.pages).length,2);
 const storage=Object.assign(f.storage,{getAlarm:async()=>null as number|null}),context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan,keyVersion:'v1',expectedRunId:45,expectedRuntimeRevision:raw(f,'configured_runtime_v1').revision,expectedAssignmentId:42,expectedPendingRevision:raw(f,'configured_runtime_v1').entries[0].pending.revision};
 const plan=await prepareNewAssignmentReadRecoveryPlan(storage,f.profile,context);
 return {...f,storage,context,auth,plan,deps,network,get now(){return now;},setNow(n:number){now=n;}};
}
const execute=(f:Awaited<ReturnType<typeof fixture>>,fetch:typeof globalThis.fetch=f.network.fetch,assertAuthorized?:()=>void)=>executeNewAssignmentReadRecovery(f.storage,f.profile,f.context,f.auth,{planDigest:f.plan.planDigest,authorizationReference:'CF_test_new_assignment_reconcile'},{fetch,now:()=>f.now,assertAuthorized});
const assignmentPage=(f:Awaited<ReturnType<typeof fixture>>)=>Object.values(f.network.pages).find(p=>p.properties.AssignmentID)!;
test('NEW assignment read-only proof verifies full Details and Notes, deletes only exact pending revision, then finalizes',async()=>{
 const f=await fixture();try{
 const canonical=JSON.parse((await exportCanonicalState(f.db,f.profile)).document),pending=canonical.tables.find((t:any)=>t.name==='pending_assignment_projections');assert.equal(pending.rows.length,2);
 const page=assignmentPage(f),blocksBefore=JSON.stringify(f.network.blocks),start=f.network.calls.length,result=await execute(f);assert.equal(result.phase,'reconciled');
 assert.ok(f.network.calls.slice(start).every(c=>c.method==='GET'||c.method==='POST'&&c.path.endsWith('/query')));assert.equal(JSON.stringify(f.network.blocks),blocksBefore);
 pending.rows=pending.rows.filter((r:any[])=>r[0]!==42);assert.deepEqual(JSON.parse((await exportCanonicalState(f.db,f.profile)).document),canonical);
 const state=raw(f,'configured_runtime_v1');assert.equal(state.stage,'finalization');assert.deepEqual(state.entries[0].outcome.pageId,page.id);assert.equal(state.entries[0].outcome.pushed,true);
 const audit=JSON.parse((f.db.prepare("SELECT document FROM new_assignment_read_recovery_v1 WHERE name='result'").get() as any).document);assert.equal(audit.historicalHumanPreservation,'unproven');assert.equal(audit.originalOutcome,'unresolved');
 if(result.phase!=='reconciled')throw Error('expected');const input={planDigest:f.plan.planDigest,auditDigest:result.auditDigest};const resume=await verifyNewAssignmentReadRecoveryResume(f.storage,f.profile,f.context,input);
 await assert.rejects(execute(f));f.setNow(resume.dueAt);const runtime=new ConfiguredSyncRuntime(f.storage,f.profile,f.deps,f.auth,{fetch:f.network.fetch,requestBudget:50,operationTimeoutMs:20000},()=>f.now);await runtime.alarm({setAlarm:async()=>{}});
 assert.equal((f.db.prepare('SELECT status FROM sync_runs WHERE id=45').get() as any).status,'ok');await assert.rejects(verifyNewAssignmentReadRecoveryResume(f.storage,f.profile,f.context,input));
 }finally{f.close();}
});
test('proof refuses frozen, missing/duplicate identity, changed properties, truncated Details and missing Notes without deleting pending',async()=>{
 for(const mode of ['frozen','missing','duplicate','property','details','notes']){const f=await fixture();try{const page=assignmentPage(f);
 if(mode==='frozen')page.properties['Do Not Sync'].checkbox=true;if(mode==='missing')delete f.network.pages[page.id];if(mode==='duplicate')f.network.pages['00000000-0000-4000-8000-000000009999']={...page,id:'00000000-0000-4000-8000-000000009999'};
 if(mode==='property')page.properties.Name.title[0].text.content='Wrong';if(mode==='details')f.network.blocks[page.id]!.splice(1,1);if(mode==='notes')f.network.blocks[page.id]=f.network.blocks[page.id]!.filter((b:any)=>b.heading_2?.rich_text?.[0]?.text?.content!==NOTES_HEADING);
 const before=f.db.prepare('SELECT * FROM pending_assignment_projections ORDER BY assignment_id').all();assert.equal((await execute(f)).phase,'failed',mode);assert.deepEqual(f.db.prepare('SELECT * FROM pending_assignment_projections ORDER BY assignment_id').all(),before);assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'uncertain');
 }finally{f.close();}}
});
test('wrong NEW flag, pending revision or context refuses before any read; canonical drift after proof keeps pending',async()=>{
 for(const mode of ['flag','revision','context','drift']){const f=await fixture();try{
 if(mode==='flag')f.db.prepare('UPDATE pending_assignment_projections SET is_new=0 WHERE assignment_id=42').run();if(mode==='revision')f.db.prepare("UPDATE pending_assignment_projections SET revision='changed' WHERE assignment_id=42").run();if(mode==='context')f.context.expectedAssignmentId=43;
 const beforeCalls=f.network.calls.length;let changed=false;
 await assert.rejects(execute(f,async(input,init)=>{const response=await f.network.fetch(input,init);if(mode==='drift'&&!changed){changed=true;f.db.prepare("UPDATE assignments SET name='changed' WHERE canvas_id=42").run();}return response;}));
 if(mode!=='drift')assert.equal(f.network.calls.length,beforeCalls);assert.ok(f.db.prepare('SELECT * FROM pending_assignment_projections WHERE assignment_id=42').get());assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'uncertain');
 }finally{f.close();}}
});
test('publication SQL rollback restores pending and old checkpoints; final ack loss preserves verified deletion and blocks replay',async()=>{
 for(const mode of ['sql','sync']){const f=await fixture();try{const before=raw(f,'configured_runtime_v1'),exec=f.storage.sql.exec.bind(f.storage.sql),sync=f.storage.sync;let syncs=0;
 if(mode==='sql')f.storage.sql.exec=(q,...v)=>{if(q.startsWith('UPDATE configured_compact_coordinator_v3'))throw Error('publish fault');return exec(q,...v);};else f.storage.sync=async()=>{if(++syncs===3)throw Error('acklost');await sync();};
 await assert.rejects(execute(f));assert.ok(f.db.prepare("SELECT document FROM new_assignment_read_recovery_v1 WHERE name='proof'").get());
 assert.equal(!!f.db.prepare('SELECT * FROM pending_assignment_projections WHERE assignment_id=42').get(),mode==='sql');if(mode==='sql')assert.deepEqual(raw(f,'configured_runtime_v1'),before);await assert.rejects(execute(f));
 }finally{f.close();}}
});
test('claim ack failure performs no read and expiry after verified proof never deletes pending',async()=>{
 for(const mode of ['claim-sync','expiry']){const f=await fixture();try{let valid=true,calls=0;if(mode==='claim-sync')f.failSync();
 await assert.rejects(execute(f,async(input,init)=>{const res=await f.network.fetch(input,init);calls++;if(String(input).endsWith('/query')&&calls>3)valid=false;return res;},()=>{if(!valid)throw Error('expired');}));
 if(mode==='claim-sync')assert.equal(calls,0);assert.ok(f.db.prepare('SELECT * FROM pending_assignment_projections WHERE assignment_id=42').get());assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'uncertain');
 }finally{f.close();}}
});
test('resume rejects pending restoration, checkpoint/context drift and altered unrelated canonical state',async()=>{
 const f=await fixture();try{
 const pending=f.db.prepare('SELECT * FROM pending_assignment_projections WHERE assignment_id=42').get() as any;
 const result=await execute(f);if(result.phase!=='reconciled')throw Error('expected');const input={planDigest:f.plan.planDigest,auditDigest:result.auditDigest};
 await assert.rejects(verifyNewAssignmentReadRecoveryResume(f.storage,f.profile,{...f.context,expectedPendingRevision:'wrong'},input));
 await assert.rejects(verifyNewAssignmentReadRecoveryResume(f.storage,f.profile,{...f.context,expectedAssignmentId:43},input));
 f.db.prepare('INSERT INTO pending_assignment_projections VALUES(?,?,?,?,?)').run(pending.assignment_id,pending.revision,pending.is_new,pending.changed_fields,pending.force_details);await assert.rejects(verifyNewAssignmentReadRecoveryResume(f.storage,f.profile,f.context,input));f.db.prepare('DELETE FROM pending_assignment_projections WHERE assignment_id=42').run();
 f.db.prepare("UPDATE meta SET value='drift' WHERE key='preserved'").run();await assert.rejects(verifyNewAssignmentReadRecoveryResume(f.storage,f.profile,f.context,input));f.db.prepare("UPDATE meta SET value='unchanged' WHERE key='preserved'").run();
 const wake=raw(f,'configured_wake_v1');f.db.prepare('UPDATE configured_wake_v1 SET document=?').run(JSON.stringify({...wake,dueAt:wake.dueAt+1}));await assert.rejects(verifyNewAssignmentReadRecoveryResume(f.storage,f.profile,f.context,input));f.db.prepare('UPDATE configured_wake_v1 SET document=?').run(JSON.stringify(wake));
 await verifyNewAssignmentReadRecoveryResume(f.storage,f.profile,f.context,input);
 }finally{f.close();}
});
