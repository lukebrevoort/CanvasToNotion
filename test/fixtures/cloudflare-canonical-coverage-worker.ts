/** Actual workerd coverage fixture. Synthetic local rows and intercepted source GETs only. */
import { SyntheticCanonicalCoverage, type CanonicalCoverageReference } from '../../src/cloudflare/canonical-coverage.js';
import { SyntheticCanonicalCycle } from '../../src/cloudflare/canonical-cycle.js';
import { createDurableSqlDatabase } from '../../src/cloudflare/canonical-sql.js';
import { createStore, type AssignmentInput } from '../../src/store/core.js';
import type { DurableSqlStorage } from '../../src/cloudflare/sqlite-storage.js';
import { SyntheticJsonTransport } from '../../src/cloudflare/transport.js';
const COURSE=990000001, EXCLUDED=990000002, FIRST=990000100;
const deps={now:()=> '2026-11-04T00:00:00.000Z',randomUUID:()=>crypto.randomUUID()};
const binding={accountId:'SYNTHETIC_account',sourceId:'SYNTHETIC_canvas',destinationId:'SYNTHETIC_notion'};
function assignment(id:number, course=COURSE, bytes=0):AssignmentInput{return {canvas_id:id,course_id:course,name:'dummy-backlog',due_at:null,calendar_due_at:null,unlock_at:null,lock_at:null,points_possible:10,description_html:bytes?'x'.repeat(bytes):null,submission_types:'[]',group_id:null,group_name:null,group_weight:null,is_quiz:false,position:null,updated_at:null,sub_workflow_state:null,sub_score:null,sub_grade:null,sub_submitted_at:null,sub_graded_at:null,sub_attempts:null,sub_late:null,sub_excused:null,sub_missing:null};}
export class SyntheticCanonicalCoverageObject {
 private db; private store; private coverage; private loseSync=false;
 constructor(private state:{storage:DurableSqlStorage}){
  this.db=createDurableSqlDatabase(state.storage);this.store=createStore(this.db,deps);
  this.coverage=new SyntheticCanonicalCoverage({sql:state.storage.sql,transactionSync:cb=>state.storage.transactionSync(cb),sync:async()=>{await state.storage.sync();if(this.loseSync){this.loseSync=false;throw Error('Dummy durability acknowledgment lost');}}},deps);
 }
 private reference():CanonicalCoverageReference|undefined{
  if(!this.db.prepare("SELECT name FROM sqlite_master WHERE name='synthetic_canonical_coverage_v1'").get())return undefined;
  const row=this.db.prepare('SELECT document FROM synthetic_canonical_coverage_v1 WHERE slot=1').get() as {document:string}|undefined;
  return row?JSON.parse(row.document).reference:undefined;
 }
 private verify=(cycle:any,context:any)=>cycle.cycleId==='SYNTHETIC_coverage_cycle' && Object.keys(binding).every(k=>context.binding[k]===binding[k as keyof typeof binding]) && context.destinations.assignmentsDbId==='SYNTHETIC_assignments_db' && context.destinations.assignmentsDsId==='SYNTHETIC_notion' && context.destinations.coursesDbId==='SYNTHETIC_courses_db' && context.destinations.coursesDsId==='SYNTHETIC_courses_ds' && context.observedCourses.length===1 && context.observedCourses[0].courseId===COURSE && context.observedCourses[0].coursePageId==='SYNTHETIC_course_page' && context.observedCourses[0].courseLabel==='dummy-course' && context.observedCourses[0].domain==='dummy.invalid';
 private async view(){const ref=this.reference();return {reference:ref??null,coverage:ref?await this.coverage.inspect(ref):null,pending:this.store.pendingProjectionsForCourse(COURSE),excluded:this.store.pendingProjectionsForCourse(EXCLUDED),runs:this.db.prepare('SELECT * FROM sync_runs').all(),watermark:this.store.lastSuccessfulSyncStart()??null};}
 async fetch(request:Request):Promise<Response>{const b=await request.json() as any;try{
  if(b.action==='initialize'){
   this.store.upsertCourse({id:COURSE,name:'dummy-course'});this.store.upsertCourse({id:EXCLUDED,name:'dummy-excluded'});
   for(let i=0;i<(b.count??3);i++)this.store.upsertAssignment(assignment(FIRST+i,COURSE,b.bytes??0));
   this.store.upsertAssignment(assignment(990900001,EXCLUDED));
   const cycle=new SyntheticCanonicalCycle(this.state.storage,deps);let source=await cycle.initialize({syntheticOnly:true,cycleId:'SYNTHETIC_coverage_cycle'});
   while(source.phase!=='source_complete')source=await cycle.step(source,new SyntheticJsonTransport({syntheticOnly:true,origin:'https://canvas.invalid',requestBudget:1,fetch:async input=>{const url=new URL(String(input));if(url.origin!=='https://canvas.invalid')throw Error('Not synthetic');return Response.json(url.pathname.endsWith('/users/self')?{id:990000005}:url.pathname.endsWith('/courses')?[{id:COURSE,name:'dummy-course',time_zone:'UTC'}]:[]);}}));
   let scheduled=false;
   const verifyCapture=(cycle:any,context:any)=>{const valid=this.verify(cycle,context);if(b.captureRace&&!scheduled){scheduled=true;queueMicrotask(()=>this.store.upsertAssignment({...assignment(FIRST),name:'dummy-raced-observation'}));}return valid;};
   await this.coverage.capture({cycle:{cycleId:source.cycleId,revision:source.revision,runId:source.runId},planRequest:{mode:'dummy',binding,destinations:{assignmentsDbId:'SYNTHETIC_assignments_db',assignmentsDsId:'SYNTHETIC_notion',coursesDbId:'SYNTHETIC_courses_db',coursesDsId:'SYNTHETIC_courses_ds'},observedCourses:[{courseId:COURSE,coursePageId:'SYNTHETIC_course_page',courseLabel:'dummy-course',domain:'dummy.invalid'}],maxOperations:1},verifyContext:verifyCapture});return Response.json(await this.view());
  }
  if(b.action==='inspect')return Response.json(await this.view());
  const ref=this.reference()!;
  if(b.action==='tamper'){
   const table=b.target==='outcome'?'synthetic_canonical_coverage_outcomes_v1':'synthetic_canonical_coverage_entries_v1';
   const row=this.db.prepare(`SELECT document FROM ${table} WHERE assignment_id=?`).get(FIRST) as {document:string};const value=JSON.parse(row.document);
   if(b.target==='outcome')value.receiptId='invalid provider receipt';else value.row.name='dummy-tampered';
   this.db.prepare(`UPDATE ${table} SET document=? WHERE assignment_id=?`).run(JSON.stringify(value),FIRST);await this.state.storage.sync();return Response.json(await this.view());
  }
  const op=(await this.coverage.inspect(ref)).entries.find(e=>e.assignmentId===(b.id??FIRST))!;
  if(b.action==='stale')this.store.upsertAssignment({...assignment(op.assignmentId),name:'dummy-new-observation'});
  const evidence={generation:b.generation??0,index:0,planDigest:'a'.repeat(64),journalPlanDigest:'b'.repeat(64),receiptId:`SYNTHETIC_receipt_${op.assignmentId}`,pageId:`SYNTHETIC_page_${op.assignmentId}`,pushed:b.pushed??true,requestsUsed:2};
  if(b.action==='rollback'){this.state.storage.transactionSync(()=>{this.coverage.stageVerifiedOutcome(ref,op,evidence,this.verify);throw Error('Dummy outer transaction rollback');});}
  else {if(b.action==='loss')this.loseSync=true;await this.coverage.commitVerifiedOutcome(ref,op,evidence,this.verify);}
  return Response.json(await this.view());
 }catch(e){return Response.json({error:e instanceof Error?e.message:'failure'}, {status:409});}}
}
export default {fetch(request:Request,env:{COVERAGE:{idFromName(name:string):unknown;get(id:unknown):{fetch(request:Request):Promise<Response>}}}){return env.COVERAGE.get(env.COVERAGE.idFromName(new URL(request.url).pathname)).fetch(request);}};
