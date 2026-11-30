import {assertNoUnclassifiedRunning,installHistoricalDisposition,validateHistoricalDisposition,sameHistoricalDisposition,type HistoricalDisposition} from './historical-disposition.js';
import { SQL_ROW_PAYLOAD_BYTES } from './sql-row-limit.js';
/** Trusted, serialized owner of the configured cycle. No HTTP/admin endpoint or
 * bootstrap authority is exposed by the deployed worker. Provision/import/arm is
 * a separate reviewed cutover. An interrupted wake or admission is never replayed. */
import type { StoreDependencies, AssignmentRow, PendingProjection } from '../store/core.js';
import { createStore } from '../store/core.js';
import { createDurableSqlDatabase } from './canonical-sql.js';
import type { DurableSqlStorage } from './sqlite-storage.js';
import { assertRuntimeNamespace } from './runtime-namespace.js';
import { assertRuntimeProfile, type RuntimeProfile } from './runtime-profile.js';
import { ConfiguredCanonicalCycle, type CanonicalCycleState } from './canonical-cycle.js';
import { CompactConfiguredJournal, configuredJournalBinding, configuredTriggerId, type CompactOperation } from './compact-journal.js';
import { DurableSqlConfiguredStorage, ReadOnlyConfiguredJournalStorage } from './compact-sqlite-storage.js';
import { CompactConfiguredCoordinator, assertCompactReadyCommitContext, type CompactReady, type CompactReadyCommitHook } from './compact-coordinator.js';
import { ConfiguredWakeDriver, deliverConfiguredAlarm, type DummyWake } from './dummy-wake.js';
import type { ConfiguredCredentialOwner } from './configured-auth.js';
import { exportCanonicalState } from './canonical-transfer.js';
import { createCanvasProvider, createNotionProvider, type ProviderOperationOptions } from './providers.js';
import { projectConfiguredCourse, projectConfiguredAssignment, type ConfiguredCourseRow } from './configured-projection.js';
const TABLE='configured_runtime_v1',SOURCE='configured_canonical_cycle_v1';
const stable=(x:any):string=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?`[${x.map(stable).join(',')}]`:`{${Object.keys(x).sort().map(k=>`${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}`;
const same=(a:unknown,b:unknown)=>stable(a)===stable(b);
const hash=async(x:unknown)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stable(x)))),b=>b.toString(16).padStart(2,'0')).join('');
function fail():never{throw Error('Configured runtime blocked; explicit reconciliation required');}
interface Entry {row:AssignmentRow;pending:PendingProjection;outcome:null|{pageId:string;pushed:boolean;evidenceDigest:string}}
interface Course {row:ConfiguredCourseRow;pageId:string;evidenceDigest:string}
interface State {version:1;profileFingerprint:string;revision:number;cycle:number;stage:DummyWake['stage'];receiptId:string;source:CanonicalCycleState;courses:Course[];entries:Entry[];coverageCaptured:boolean;archive:null|{cycles:number;root:string;lastRunId:number};cutoverReference:string;historicalDisposition?:HistoricalDisposition}
export class ConfiguredSyncRuntime {
  private readonly db;private readonly store;private readonly journal;private readonly gate;private readonly source;private readonly wake;
  private tail:Promise<void>=Promise.resolve();private failed=false;
  constructor(private readonly storage:DurableSqlStorage,private readonly profile:RuntimeProfile,private readonly dependencies:StoreDependencies,
    private readonly auth:ConfiguredCredentialOwner,private readonly options:ProviderOperationOptions,private readonly now:()=>number){
    assertRuntimeProfile(profile);assertRuntimeNamespace(storage,true);this.db=createDurableSqlDatabase(storage);
    this.store=createStore(this.db,dependencies,{existingOnly:true});
    this.journal=new CompactConfiguredJournal(new DurableSqlConfiguredStorage(storage),profile);
    this.gate=new CompactConfiguredCoordinator(storage,profile,ready=>this.verifyReady(ready));
    this.source=new ConfiguredCanonicalCycle(storage,dependencies,profile);this.wake=new ConfiguredWakeDriver(storage,profile);
    if(options.operationTimeoutMs>299000||options.requestBudget>50)fail();
  }
  private read():State {
    const row=this.db.prepare(`SELECT document FROM ${TABLE} WHERE slot=1`).get() as {document:string}|undefined;if(!row)fail();
    const s=JSON.parse(row.document) as State;
    if(s.version!==1||s.profileFingerprint!==this.profile.fingerprint||!Number.isSafeInteger(s.revision)||s.revision<0||s.courses.length>200||s.entries.length>1000)fail();return s;
  }
  private put(s:State){const document=JSON.stringify(s);if(new TextEncoder().encode(document).length>SQL_ROW_PAYLOAD_BYTES)fail();this.db.prepare(`INSERT INTO ${TABLE} VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document`).run(document);}
  private rawSource():CanonicalCycleState {return JSON.parse((this.db.prepare(`SELECT document FROM ${SOURCE} WHERE slot=1`).get() as {document:string}).document);}
  private assertCanonical(s:State){
    assertNoUnclassifiedRunning(this.db,this.profile,s.historicalDisposition,s.source.runId);
    if(s.historicalDisposition?.cutoverReference!==undefined&&s.historicalDisposition.cutoverReference!==s.cutoverReference)fail();
    if(!same(this.rawSource(),s.source))fail();
    const run=this.db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get() as any;
    if(!run||run.id!==s.source.runId||run.started_at!==s.source.startedAt||run.error!==null||run.status!==(s.source.phase==='finalized'?'ok':'running'))fail();
    for(const c of s.courses)if(!same(this.db.prepare('SELECT * FROM courses WHERE canvas_id=?').get(c.row.canvas_id),c.row))fail();
    for(const e of s.entries){
      if(!same(this.store.getAssignment(e.row.canvas_id),e.row)||!same(this.db.prepare('SELECT * FROM pending_assignment_projections WHERE assignment_id=?').get(e.row.canvas_id)??null,e.outcome?.pushed?null:e.pending))fail();
    }
    if(s.coverageCaptured){
      const expected=s.entries.filter(e=>!e.outcome?.pushed).map(e=>e.pending).sort((a,b)=>a.assignment_id-b.assignment_id);
      const actual=s.source.courses.flatMap(c=>this.store.pendingProjectionsForCourse(c.id)).sort((a,b)=>a.assignment_id-b.assignment_id);
      if(!same(actual,expected))fail();
    }
  }
  private async verifyReady(ready:CompactReady,journal=this.journal){
    try{const s=this.read(),j=await journal.inspect();this.assertCanonical(s);
      return !this.failed&&j.active===null&&j.generation===ready.reference.journalGeneration&&j.rootDigest===ready.reference.journalRootDigest&&same(j.latestTerminal,ready.terminal)&&ready.reference.cursorId===`CF_runtime_${s.revision}`&&ready.receiptId===s.receiptId;
    }catch{return false;}
  }
  /** Offline reviewed bootstrap only, after import and external one-writer proof.
   * cutoverReference names that independently verified evidence, not a boolean
   * claim that this class can establish. Never wire this to a public endpoint. */
  async initialize(expectedImportDigest:string,cutoverReference:string,historicalDisposition?:HistoricalDisposition){
    if(!/^[a-f0-9]{64}$/.test(expectedImportDigest)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(cutoverReference))fail();
    const imported=JSON.parse((this.db.prepare('SELECT document FROM canonical_import_v1 WHERE slot=1').get() as {document:string}).document);
    if(imported.digest!==expectedImportDigest||imported.profileFingerprint!==this.profile.fingerprint)fail();
    if((await exportCanonicalState(this.db,this.profile)).digest!==expectedImportDigest)fail();
    if(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(TABLE))fail();
    const disposition=historicalDisposition===undefined?undefined:validateHistoricalDisposition(historicalDisposition,{profileFingerprint:this.profile.fingerprint,snapshotDigest:expectedImportDigest,cutoverReference});
    if(disposition)await installHistoricalDisposition(this.storage,this.profile,disposition,{snapshotDigest:expectedImportDigest,cutoverReference});
    const source=await this.source.initialize({syntheticOnly:false,cycleId:'CF_cycle_0',...(disposition?{historicalDisposition:disposition}:{})});
    await this.journal.initialize(configuredJournalBinding(this.profile));await this.auth.inspect();
    this.storage.transactionSync(()=>{this.db.exec(`CREATE TABLE ${TABLE}(slot INTEGER PRIMARY KEY CHECK(slot=1),document TEXT NOT NULL)`);this.put({version:1,profileFingerprint:this.profile.fingerprint,revision:0,cycle:0,stage:'source',receiptId:'CF_runtime_initial',source,courses:[],entries:[],coverageCaptured:false,archive:null,cutoverReference,...(disposition?{historicalDisposition:disposition}:{})});});await this.storage.sync();
    await this.gate.initialize();await this.gate.importArtifact({artifactId:'CF_canonical_import',artifactDigest:expectedImportDigest,cursorId:'CF_runtime_0',journalGeneration:0,journalRootDigest:'0'.repeat(64)},async()=>({receiptId:'CF_runtime_initial'}));
    return this.wake.initialize(this.now());
  }
  async inspect(){return {state:structuredClone(this.read()),journal:await this.journal.inspect(),gate:await this.gate.inspect(),wake:await this.wake.inspect()};}
  private assertPendingProjectionProvenance(source:CanonicalCycleState){
    let count=0;
    for(const course of source.courses)for(const pending of this.store.pendingProjectionsForCourse(course.id)){
      if(++count>1000)fail();
      const row=this.store.getAssignment(pending.assignment_id);
      // Opaque legacy markers require provenance before choosing skip/recreate.
      if(!row||row.pruned_at!==undefined&&row.pruned_at!==null)fail();
    }
  }
  private async step(w:Readonly<DummyWake>):Promise<{complete:boolean}>{
    const before=this.read();if(w.cycle!==before.cycle||w.stage!==before.stage)fail();this.assertCanonical(before);
    if(w.stage==='course'||w.stage==='coverage'||w.stage==='assignment')this.assertPendingProjectionProvenance(before.source);
    const next=structuredClone(before);next.revision++;let complete=true;
    const auth=await this.auth.inspect();if(auth.phase!=='ready')fail();
    const refresh=w.stage==='source'&&before.source.phase!=='observations'&&await this.auth.canvasNeedsRefresh(this.now(),this.options.operationTimeoutMs+1000);
    const operation:CompactOperation=refresh?await this.auth.refreshPlan(auth.generation):{kind:'write',targetId:`CF_${w.stage.replace('-','_')}`,requestDigest:await hash({profile:this.profile.fingerprint,state:before})};
    const ready=(await this.gate.inspect()).ready;if(!ready)fail();
    let hook:CompactReadyCommitHook|undefined;
    // Finalization/next-cycle canonical updates occur in the coordinator's exact
    // ready-publication transaction. Callback work prepares detached evidence.
    let commit:((ready:Readonly<CompactReady>)=>void)|undefined;
    hook=context=>{assertCompactReadyCommitContext(context,this.storage);if(commit)commit(context.ready);};
    await this.gate.run({triggerId:configuredTriggerId(this.profile,ready.reference.journalGeneration),expected:ready.reference,nextCursorId:`CF_runtime_${next.revision}`,plan:[operation]},async admission=>{
      const handle=await this.journal.admit(admission);
      const effect=async(token?:string)=>{
        if(!same(this.read(),before))fail();this.assertCanonical(before);
        if(refresh){complete=false;}
        else if(w.stage==='source'){
          const provider=token?createCanvasProvider(this.profile,{canvasAccessToken:token},{...this.options,retryCanvasGet:true}):undefined;
          next.source=await this.source.step({cycleId:before.source.cycleId,revision:before.source.revision},provider);
          provider?.assertOperationComplete();complete=next.source.phase==='source_complete';
        }else if(w.stage==='course'){
          const todo=before.source.courses.find(c=>!before.courses.some(m=>m.row.canvas_id===c.id));
          if(todo){
            const row=this.db.prepare('SELECT * FROM courses WHERE canvas_id=?').get(todo.id) as ConfiguredCourseRow;
            const provider=createNotionProvider(this.profile,{notionAccessToken:token!},this.options),result=await projectConfiguredCourse(provider,this.profile,row);
            if(!same(this.db.prepare('SELECT * FROM courses WHERE canvas_id=?').get(todo.id),row))fail();
            next.courses.push({row,pageId:result.pageId,evidenceDigest:await hash(result.evidence)});
          }
          complete=next.courses.length===before.source.courses.length;
        }else if(w.stage==='coverage'){
          if(before.coverageCaptured||!same(before.courses.map(c=>c.row.canvas_id).sort((a,b)=>a-b),before.source.courses.map(c=>c.id).sort((a,b)=>a-b)))fail();
          next.entries=before.source.courses.flatMap(c=>this.store.pendingProjectionsForCourse(c.id)).map(pending=>({pending,row:this.store.getAssignment(pending.assignment_id)!,outcome:null})).sort((a,b)=>a.pending.assignment_id-b.pending.assignment_id);
          if(next.entries.length>1000||next.entries.some(e=>!e.row))fail();next.coverageCaptured=true;
        }else if(w.stage==='assignment'){
          const index=before.entries.findIndex(e=>!e.outcome);
          if(index>=0){const e=before.entries[index]!,course=before.courses.find(c=>c.row.canvas_id===e.row.course_id);if(!course)fail();
            const provider=createNotionProvider(this.profile,{notionAccessToken:token!},this.options);
            const result=await projectConfiguredAssignment(provider,this.profile,{row:e.row,pending:e.pending,coursePageId:course.pageId,courseLabel:course.row.course_code?.trim()||course.row.name});
            next.entries[index]!.outcome={pageId:result.pageId,pushed:result.pushed,evidenceDigest:await hash(result.evidence)};
          }
          complete=next.entries.every(e=>e.outcome!==null);
        }else if(w.stage==='finalization'){
          if(!before.coverageCaptured||before.entries.some(e=>!e.outcome)||before.source.phase!=='source_complete'||before.source.fallbackUnavailable)fail();
          const finishedAt=this.dependencies.now();if(!Number.isFinite(Date.parse(finishedAt))||Date.parse(finishedAt)<Date.parse(before.source.startedAt))fail();
          const coverageReference={coverageId:`CF_coverage_${before.cycle}`,cycleId:before.source.cycleId,revision:before.source.revision,runId:before.source.runId,count:before.entries.length,checksum:await hash(before.entries)};
          const courseArtifactReference={artifactId:`CF_courses_${before.cycle}`,artifactDigest:await hash(before.courses)};
          const changesPushed=before.entries.filter(e=>e.outcome!.pushed).length,deferred=before.entries.length-changesPushed;
          commit=published=>{
            this.assertCanonical(next);if(!same(this.read(),next))fail();
            next.source={...before.source,revision:before.source.revision+1,status:'finalized',phase:'finalized',finalization:{sourceRevision:before.source.revision,finishedAt,changesPushed,deferred,coverageReference,courseArtifactReference,ready:structuredClone(published)}};
            this.db.prepare("UPDATE sync_runs SET status='ok',finished_at=?,courses_seen=?,assignments_seen=?,changes_pushed=?,error=NULL WHERE id=? AND status='running'").run(finishedAt,before.source.coursesSeen,before.source.assignmentsSeen,changesPushed,before.source.runId);
            this.db.prepare(`UPDATE ${SOURCE} SET document=? WHERE slot=1`).run(JSON.stringify(next.source));this.put(next);
          };
        }else if(w.stage==='next-cycle'){
          if(before.source.phase!=='finalized'||before.entries.some(e=>!e.outcome))fail();
          const startedAt=this.dependencies.now();if(!Number.isFinite(Date.parse(startedAt))||Date.parse(startedAt)<Date.parse(before.source.finalization!.finishedAt))fail();
          const archive={cycles:(before.archive?.cycles??0)+1,root:await hash({previous:before.archive?.root??'0'.repeat(64),completed:before}),lastRunId:before.source.runId};
          commit=()=>{
            this.assertCanonical(next);if(!same(this.read(),next))fail();assertNoUnclassifiedRunning(this.db,this.profile,next.historicalDisposition);
            const runId=Number(this.db.prepare('INSERT INTO sync_runs(started_at) VALUES(?)').run(startedAt).lastInsertRowid);
            next.source={schemaVersion:1,syntheticOnly:false,profileFingerprint:this.profile.fingerprint,cycleId:`CF_cycle_${before.cycle+1}`,revision:0,status:'ready',phase:'me',runId,startedAt,since:before.source.startedAt,full:false,userId:null,courses:[],courseIndex:0,groups:[],page:null,staged:null,coursesSeen:0,assignmentsSeen:0,fallbackUnavailable:0};
            next.cycle++;next.courses=[];next.entries=[];next.coverageCaptured=false;next.archive=archive;
            this.db.prepare(`UPDATE ${SOURCE} SET document=? WHERE slot=1`).run(JSON.stringify(next.source));this.put(next);
          };
        }
        if(complete)next.stage=({source:'course',course:'coverage',coverage:'assignment',assignment:'finalization',finalization:'next-cycle','next-cycle':'source'} as const)[w.stage];
        next.receiptId=`CF_runtime_${next.revision}_${await hash(next)}`;
        this.storage.transactionSync(()=>{
          if(!same(this.read(),before))fail();
          // Source step already atomically advanced its own exact checkpoint.
          this.assertCanonical({...before,source:next.source});
          for(let i=0;i<next.entries.length;i++)if(next.entries[i]!.outcome?.pushed&&!before.entries[i]?.outcome){
            const e=next.entries[i]!;if(!same(this.db.prepare('SELECT * FROM pending_assignment_projections WHERE assignment_id=?').get(e.row.canvas_id),e.pending)||!same(this.store.getAssignment(e.row.canvas_id),e.row))fail();
            if(this.db.prepare('DELETE FROM pending_assignment_projections WHERE assignment_id=? AND revision=?').run(e.row.canvas_id,e.pending.revision).changes!==1)fail();
          }
          this.put(next);
        });await this.storage.sync();return {receiptId:next.receiptId};
      };
      if(refresh){await this.auth.refresh(this.journal,handle,0,auth.generation,{fetch:this.options.fetch,now:this.now});await effect();}
      else if(w.stage==='source'&&before.source.phase!=='observations'||w.stage==='course'&&before.courses.length<before.source.courses.length||w.stage==='assignment'&&before.entries.some(e=>!e.outcome)){
        await this.auth.withCredential(this.journal,handle,0,auth.generation,w.stage==='source'?'canvas':'notion',this.now,this.options.operationTimeoutMs+1000,effect);
      }else await this.journal.execute(handle,0,()=>effect());
      return {terminal:await this.journal.finish(handle),receiptId:next.receiptId};
    },hook);
    return {complete};
  }
  private async initialEvidence(expectedDigest:string,cutoverReference:string){
    if(this.failed||!/^[a-f0-9]{64}$/.test(expectedDigest))fail();
    const journal=new CompactConfiguredJournal(new ReadOnlyConfiguredJournalStorage(this.storage),this.profile);
    const s=this.read(),wake=await this.wake.inspectReadOnly(),gate=await this.gate.inspect(),auth=await this.auth.inspect();
    const imported=JSON.parse((this.db.prepare('SELECT document FROM canonical_import_v1 WHERE slot=1').get() as {document:string}).document);
    if(s.revision!==0||s.cycle!==0||s.stage!=='source'||s.cutoverReference!==cutoverReference||s.receiptId!=='CF_runtime_initial'||
      s.courses.length!==0||s.entries.length!==0||s.coverageCaptured!==false||s.archive!==null||
      s.source.revision!==0||s.source.cycleId!=='CF_cycle_0'||s.source.phase!=='me'||
      imported.digest!==expectedDigest||imported.profileFingerprint!==this.profile.fingerprint||
      !wake||wake.revision!==0||wake.cycle!==0||wake.stage!=='source'||wake.phase!=='ready'||
      gate.phase!=='ready'||gate.generation!==0||gate.active!==null||!gate.ready||
      gate.ready.reference.artifactId!=='CF_canonical_import'||gate.ready.reference.artifactDigest!==expectedDigest||
      gate.ready.reference.journalGeneration!==0||gate.ready.reference.journalRootDigest!=='0'.repeat(64)||gate.ready.terminal!==null||
      !await this.verifyReady(gate.ready,journal)||auth.phase!=='ready'||auth.generation!==0)fail();
    await this.source.inspect();
    return wake;
  }
  /** Existing initial evidence only; never initializes, syncs, decrypts or arms. */
  inspectInitial(expectedDigest:string,cutoverReference:string,expectedHistoricalDisposition?:HistoricalDisposition):Promise<{revision:0;cycle:0;stage:'source';phase:'ready'}>{
    const p=this.tail.then(async()=>{
      if(!sameHistoricalDisposition(this.read().historicalDisposition,expectedHistoricalDisposition))fail();
      await this.initialEvidence(expectedDigest,cutoverReference);
      return {revision:0 as const,cycle:0 as const,stage:'source' as const,phase:'ready' as const};
    });this.tail=p.then(()=>undefined,()=>undefined);return p;
  }
  /** Private one-time cutover control. Never resets/replays advanced state. The
   * temporary caller owns an independently approved, durable one-use capability. */
  armInitial(expectedDigest:string,cutoverReference:string,alarms:{setAlarm(at:number):Promise<void>},expiresAt:number,expectedHistoricalDisposition?:HistoricalDisposition):Promise<void>{
    const p=this.tail.then(async()=>{
      if(!sameHistoricalDisposition(this.read().historicalDisposition,expectedHistoricalDisposition))fail();
      const wake=await this.initialEvidence(expectedDigest,cutoverReference);
      const now=this.now();if(!Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(expiresAt)||now>=expiresAt)fail();
      await alarms.setAlarm(Math.max(now,wake.dueAt));
    });this.tail=p.then(()=>undefined,()=>undefined);return p;
  }
  /** Serialize bootstrap/control separately; this is the sole recurring entry. */
  alarm(alarms:{setAlarm(at:number):Promise<void>}):Promise<void>{
    const p=this.tail.then(async()=>{if(this.failed)fail();try{await deliverConfiguredAlarm(this.wake,alarms,{now:this.now,verify:async()=>{const gate=await this.gate.inspect();if(gate.phase!=='ready'||!gate.ready||!await this.verifyReady(gate.ready))fail();await this.source.inspect();},step:w=>this.step(w)});}catch{
      // A setAlarm rejection before claim or after committed successor is only
      // a scheduling failure. The watchdog may rearm that exact ready state.
      const wake=await this.wake.inspect(),gate=await this.gate.inspect();
      if(wake?.phase!=='ready'||gate.phase!=='ready'||!gate.ready||!await this.verifyReady(gate.ready))this.failed=true;
      fail();
    }});
    this.tail=p.then(()=>undefined,()=>undefined);return p;
  }
}
