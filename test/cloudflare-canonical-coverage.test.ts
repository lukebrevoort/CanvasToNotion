import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { createStore, type AssignmentInput } from "../src/store/core.js";
import { planCanonicalPendingBatch, type CanonicalPlanRequest } from "../src/cloudflare/canonical-plan.js";
import { SyntheticCanonicalCoverage, CanonicalCoverageError, type CanonicalCoverageEvidence } from "../src/cloudflare/canonical-coverage.js";
import type { DurableSqlStorage } from "../src/cloudflare/sqlite-storage.js";
const cid=990000001,aid=990000100,now="2026-01-01T00:00:00.000Z";
const binding={accountId:"SYNTHETIC_account",sourceId:"SYNTHETIC_canvas",destinationId:"SYNTHETIC_notion"};
const request=():CanonicalPlanRequest=>({mode:"dummy",binding,destinations:{assignmentsDbId:"SYNTHETIC_assignments_db",assignmentsDsId:"SYNTHETIC_notion",coursesDbId:"SYNTHETIC_courses_db",coursesDsId:"SYNTHETIC_courses_ds"},observedCourses:[{courseId:cid,coursePageId:"SYNTHETIC_course_page",courseLabel:"dummy-course",domain:"dummy.invalid"}],maxOperations:20});
const assignment=(id=aid,courseId=cid):AssignmentInput=>({canvas_id:id,course_id:courseId,name:"dummy-assignment",due_at:null,calendar_due_at:null,unlock_at:null,lock_at:null,points_possible:10,description_html:null,submission_types:"[]",group_id:null,group_name:null,group_weight:null,is_quiz:false,position:null,updated_at:null,sub_workflow_state:null,sub_score:null,sub_grade:null,sub_submitted_at:null,sub_graded_at:null,sub_attempts:null,sub_late:null,sub_excused:false,sub_missing:true});
const evidence=(index=0,pushed=true):CanonicalCoverageEvidence=>({generation:1,index,planDigest:"a".repeat(64),journalPlanDigest:"b".repeat(64),receiptId:`SYNTHETIC_receipt_${index}`,pageId:`SYNTHETIC_page_${index}`,pushed,requestsUsed:3});
const verify=()=>true;
function fixture(count=1){
 const db=new Database(":memory:");db.pragma("foreign_keys = ON");let sequence=0,failSync=false;
 const deps={now:()=>now,randomUUID:()=>`00000000-0000-4000-8000-${String(++sequence).padStart(12,"0")}`};
 const store=createStore(db,deps);store.upsertCourse({id:cid,name:"dummy-course"});
 for(let i=0;i<count;i++)store.upsertAssignment(assignment(aid+i));
 const runId=store.startSyncRun(),cycle={cycleId:"SYNTHETIC_cycle",revision:1,runId};
 db.exec("CREATE TABLE synthetic_canonical_cycle_v1(slot INTEGER PRIMARY KEY,document TEXT)");
 db.prepare("INSERT INTO synthetic_canonical_cycle_v1 VALUES(1,?)").run(JSON.stringify({schemaVersion:1,syntheticOnly:true,...cycle,startedAt:now,status:"source_complete",phase:"source_complete",courses:[{id:cid,timeZone:null}],assignmentsSeen:0}));
 const storage:DurableSqlStorage={sql:{exec(query,...values){
  if(query.trim().startsWith("CREATE TABLE")&&query.split(";").filter(s=>s.trim()).length>1){db.exec(query);return{toArray:()=>[]};}
  const s=db.prepare(query),rows=s.reader?s.all(...values):(s.run(...values),[]);return{toArray:()=>rows as any};
 }},transactionSync:cb=>db.transaction(cb)(),sync:async()=>{if(failSync)throw Error("dummy lost sync");}};
 const ledger=new SyntheticCanonicalCoverage(storage,deps);
 const capture=()=>ledger.capture({cycle,planRequest:request(),verifyContext:verify});
 return{db,deps,store,storage,cycle,ledger,capture,setFailSync:()=>{failSync=true;}};
}
const code=(c:string)=>(e:unknown)=>e instanceof CanonicalCoverageError&&e.code===c;

test("coverage captures complete older backlog only in observed courses, with deterministic checksum and exact planner digests",async()=>{
 const f=fixture(23);try{
  f.store.upsertCourse({id:cid+1,name:"dummy-concluded"});f.store.upsertAssignment(assignment(990000900,cid+1));
  const ref=await f.capture(),snapshot=await f.ledger.inspect(ref),plan=await planCanonicalPendingBatch(f.store,request());
  assert.equal(ref.count,23);assert.equal(snapshot.entries.length,23);assert.deepEqual(snapshot.outcomes,[]);
  assert.deepEqual(snapshot.entries.slice(0,20),plan.operations);assert.equal(snapshot.entries.some(e=>e.assignmentId===990000900),false);
  assert.equal(f.store.lastSuccessfulSyncStart(),undefined);assert.equal(f.store.pendingProjectionsForCourse(cid).length,23);
  await assert.rejects(f.capture(),code("exists"));
  const other=fixture(23);try{assert.deepEqual(await other.capture(),ref);}finally{other.db.close();}
 }finally{f.db.close();}
});

test("immutable per-cycle outcomes survive multiple batches and restart including every deferred identity",async()=>{
 const f=fixture(23);try{
  const ref=await f.capture(),first=await planCanonicalPendingBatch(f.store,request());
  for(const [index,op]of first.operations.entries())await f.ledger.commitVerifiedOutcome(ref,op,evidence(index,index%2===0),verify);
  const next=await planCanonicalPendingBatch(f.store,{...request(),attemptedAssignmentIds:first.operations.map(o=>o.assignmentId)});
  for(const [index,op]of next.operations.entries())await f.ledger.commitVerifiedOutcome(ref,op,{...evidence(index),generation:2},verify);
  const restored=new SyntheticCanonicalCoverage(f.storage,f.deps),snapshot=await restored.inspect(ref);
  assert.equal(snapshot.entries.length,23);assert.equal(snapshot.outcomes.length,23);
  assert.equal(snapshot.outcomes.filter(o=>o.pushed).length,13);assert.equal(snapshot.outcomes.filter(o=>!o.pushed).length,10);
  assert.equal(f.store.pendingProjectionsForCourse(cid).length,10);assert.equal(f.store.lastSuccessfulSyncStart(),undefined);
  await assert.rejects(restored.commitVerifiedOutcome(ref,first.operations[1]!,evidence(1,false),verify),code("completed"));
 }finally{f.db.close();}
});

test("coverage cap rejects more than1000 identities and more than4MiB before persisting evidence",async()=>{
 for(const mode of["count","bytes"]){const f=fixture(mode==="count"?1001:1);try{
  if(mode==="bytes")f.store.upsertAssignment({...assignment(),description_html:"x".repeat(4*1024*1024)});
  await assert.rejects(f.capture(),code("capacity"));
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='synthetic_canonical_coverage_v1'").get(),undefined);
  assert.equal(f.store.pendingProjectionsForCourse(cid).length,mode==="count"?1001:1);
 }finally{f.db.close();}}
});

test("capture rejects a canonical change across hashing awaits and persists no stale manifest",async()=>{
 const f=fixture();try{
  let checks=0;
  await assert.rejects(f.ledger.capture({cycle:f.cycle,planRequest:request(),verifyContext:()=>{
   if(++checks===1)queueMicrotask(()=>f.store.upsertAssignment({...assignment(),name:"dummy-changed-during-hash"}));return true;
  }}),code("stale"));
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='synthetic_canonical_coverage_v1'").get(),undefined);
 }finally{f.db.close();}
});

test("same-revision force flags and caller-relabeled payloads cannot acknowledge a covered operation",async()=>{
 const f=fixture();try{
  const ref=await f.capture(),plan=await planCanonicalPendingBatch(f.store,request()),op=plan.operations[0]!;
  await assert.rejects(f.ledger.commitVerifiedOutcome(ref,{...op,row:{...op.row,name:"dummy-relabeled"}},evidence(),verify),code("stale"));
  f.store.upsertAssignment(assignment(),{forceProjection:true});assert.equal(f.store.pendingProjectionsForCourse(cid)[0]!.revision,op.revision);
  await assert.rejects(f.ledger.commitVerifiedOutcome(ref,op,evidence(),verify),code("stale"));
  assert.equal((await f.ledger.inspect(ref)).outcomes.length,0);assert.equal(f.store.pendingProjectionsForCourse(cid).length,1);
 }finally{f.db.close();}
});

test("outer transaction rollback restores both pending and staged coverage outcome",async()=>{
 const f=fixture();try{
  const ref=await f.capture(),op=(await planCanonicalPendingBatch(f.store,request())).operations[0]!;
  assert.throws(()=>f.storage.transactionSync(()=>{f.ledger.stageVerifiedOutcome(ref,op,evidence(),verify);throw Error("dummy outer rollback");}),/dummy outer rollback/);
  assert.equal(f.store.pendingProjectionsForCourse(cid).length,1);assert.equal((await f.ledger.inspect(ref)).outcomes.length,0);
  await f.ledger.commitVerifiedOutcome(ref,op,evidence(),verify);assert.equal((await f.ledger.inspect(ref)).outcomes.length,1);
 }finally{f.db.close();}
});

test("lost coverage durability retains committed evidence and poisons further acknowledgments",async()=>{
 const f=fixture(2);try{
  const ref=await f.capture(),plan=await planCanonicalPendingBatch(f.store,request());f.setFailSync();
  await assert.rejects(f.ledger.commitVerifiedOutcome(ref,plan.operations[0]!,evidence(),verify),code("uncertain"));
  assert.equal((await f.ledger.inspect(ref)).outcomes.length,1);assert.equal(f.store.pendingProjectionsForCourse(cid).length,1);
  await assert.rejects(f.ledger.commitVerifiedOutcome(ref,plan.operations[1]!,evidence(1),verify),code("uncertain"));
 }finally{f.db.close();}
});

test("wrong source/current run/context and tampered manifest checksum fail closed",async()=>{
 for(const mode of["source","context","run"]){const f=fixture();try{
  if(mode==="run")f.store.startSyncRun();
  await assert.rejects(f.ledger.capture({cycle:{...f.cycle,revision:mode==="source"?2:1},planRequest:request(),verifyContext:()=>mode!=="context"}));
 }finally{f.db.close();}}
 const f=fixture();try{
  const ref=await f.capture();const row=f.db.prepare("SELECT document FROM synthetic_canonical_coverage_entries_v1 WHERE assignment_id=?").get(aid) as {document:string};
  const changed=JSON.parse(row.document);changed.row.name="dummy-corrupt";
  f.db.prepare("UPDATE synthetic_canonical_coverage_entries_v1 SET document=? WHERE assignment_id=?").run(JSON.stringify(changed),aid);
  await assert.rejects(f.ledger.inspect(ref),code("stale"));
 }finally{f.db.close();}
});

test("coverage Worker bundle excludes Node/native/config runtime imports",async()=>{
 const result=await build({entryPoints:["src/cloudflare/canonical-coverage.ts"],bundle:true,write:false,format:"esm",platform:"browser",metafile:true});
 assert.equal(Object.keys(result.metafile!.inputs).some(p=>/node_modules|src\/(?:config|store\/db)/.test(p)),false);
});

test("coverage checksum binds exact sealed course artifact reference and supplies it on every acknowledgment",async()=>{
 const f=fixture();try{
  const artifact={artifactId:"SYNTHETIC_course_artifact",artifactDigest:"c".repeat(64)};let verified=0;
  const verifier=(_cycle:unknown,_context:unknown,received:unknown)=>{verified++;assert.deepEqual(received,artifact);return true;};
  const ref=await f.ledger.capture({cycle:f.cycle,planRequest:request(),courseArtifactReference:artifact,verifyContext:verifier});
  const snapshot=await f.ledger.inspect(ref);assert.deepEqual(snapshot.courseArtifactReference,artifact);
  const other=fixture();try{assert.notEqual((await other.capture()).checksum,ref.checksum);}finally{other.db.close();}
  const op=(await planCanonicalPendingBatch(f.store,request())).operations[0]!;
  await assert.rejects(f.ledger.commitVerifiedOutcome(ref,op,evidence(),()=>false),code("context"));
  await f.ledger.commitVerifiedOutcome(ref,op,evidence(),verifier);assert.ok(verified>=3);
  const header=JSON.parse((f.db.prepare("SELECT document FROM synthetic_canonical_coverage_v1 WHERE slot=1").get() as {document:string}).document);
  header.courseArtifactReference.artifactId="SYNTHETIC_replaced_artifact";
  f.db.prepare("UPDATE synthetic_canonical_coverage_v1 SET document=? WHERE slot=1").run(JSON.stringify(header));
  await assert.rejects(f.ledger.inspect(ref),code("stale"));
 }finally{f.db.close();}
});

test("standalone outcome commits serialize through durability and queued second never stages after first failure",async()=>{
 const f=fixture(2);try{
  const ref=await f.capture(),ops=(await planCanonicalPendingBatch(f.store,request())).operations;
  let release!:(reason:Error)=>void,started!:()=>void;
  const entered=new Promise<void>(resolve=>{started=resolve;});
  f.storage.sync=()=>{started();return new Promise<void>((_resolve,reject)=>{release=reject;});};
  const first=f.ledger.commitVerifiedOutcome(ref,ops[0]!,evidence(),verify);await entered;
  const second=f.ledger.commitVerifiedOutcome(ref,ops[1]!,evidence(1),verify);
  await Promise.resolve();assert.equal(f.store.pendingProjectionsForCourse(cid).length,1);
  assert.equal(f.store.pendingProjectionsForCourse(cid)[0]!.assignment_id,ops[1]!.assignmentId);
  release(Error("dummy durability rejected"));await assert.rejects(first,code("uncertain"));await assert.rejects(second,code("uncertain"));
  assert.equal((await f.ledger.inspect(ref)).outcomes.length,1);
 }finally{f.db.close();}
});

test("full-scope preflight rejects outcome mutation or extra manifest rows after checksum verification",async()=>{
 for(const mode of["outcome","manifest"]){const f=fixture();try{
  const ref=await f.capture(),op=(await planCanonicalPendingBatch(f.store,request())).operations[0]!;
  await f.ledger.commitVerifiedOutcome(ref,op,evidence(0,false),verify);
  const plan=await planCanonicalPendingBatch(f.store,{...request(),attemptedAssignmentIds:[aid]});
  f.ledger.assertPlan(ref,plan,verify);
  if(mode==="outcome"){
   const row=f.db.prepare("SELECT document FROM synthetic_canonical_coverage_outcomes_v1 WHERE assignment_id=?").get(aid) as {document:string};
   const changed=JSON.parse(row.document);changed.receiptId="SYNTHETIC_changed_valid_shape";
   f.db.prepare("UPDATE synthetic_canonical_coverage_outcomes_v1 SET document=? WHERE assignment_id=?").run(JSON.stringify(changed),aid);
  }else f.db.prepare("INSERT INTO synthetic_canonical_coverage_entries_v1 VALUES(?,?)").run(aid+1,JSON.stringify(op));
  assert.throws(()=>f.ledger.assertPlan(ref,plan,verify),code("stale"));
 }finally{f.db.close();}}
});

test('coverage reuses empty working schemas but refuses orphan entries without a header',async()=>{
 for(const orphan of [false,true]) {const f=fixture();try{
  await f.capture();
  f.db.prepare('DELETE FROM synthetic_canonical_coverage_v1 WHERE slot=1').run();
  if(!orphan)f.db.prepare('DELETE FROM synthetic_canonical_coverage_entries_v1 WHERE assignment_id=?').run(aid);
  const fresh=new SyntheticCanonicalCoverage(f.storage,f.deps);
  const capture=()=>fresh.capture({cycle:f.cycle,planRequest:request(),verifyContext:verify});
  if(orphan){await assert.rejects(capture(),code('exists'));assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM synthetic_canonical_coverage_entries_v1').get() as any).n,1);}
  else {const ref=await capture();assert.equal(ref.count,1);assert.equal((await fresh.inspect(ref)).entries.length,1);}
 }finally{f.db.close();}}
});
