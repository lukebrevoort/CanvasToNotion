/** Private persisted telemetry only. No runtime construction, keys, providers,
 * schema creation, sync, alarm changes, or recovery authority. */
import type {DurableSqlStorage} from './sqlite-storage.js';
import {assertRuntimeProfile,type RuntimeProfile} from './runtime-profile.js';
import {assertRuntimeNamespace} from './runtime-namespace.js';
import {createDurableSqlDatabase} from './canonical-sql.js';
import {assertNoUnclassifiedRunning,sameHistoricalDisposition,type HistoricalDisposition} from './historical-disposition.js';
import {CompactConfiguredJournal} from './compact-journal.js';
import {ReadOnlyConfiguredJournalStorage} from './compact-sqlite-storage.js';
import {CompactConfiguredCoordinator} from './compact-coordinator.js';
import {readBlockedSourceFailure} from './source-failure-ledger.js';
import {ConfiguredWakeDriver} from './dummy-wake.js';
export const LIVE_STATUS_CHECKPOINTS=['namespace','capture','alarm','bindings','source-checkpoint','historical-rows','journal','coordinator','wake','source-shape','ready-coherence','current-run','completed-run','stable-readback'] as const;
export class LiveStatusDiagnostic extends Error {
 constructor(readonly checkpoint:typeof LIVE_STATUS_CHECKPOINTS[number],readonly phases?:LivePhaseDiagnostic){super('Private live status unavailable');}
}
interface LivePhaseDiagnostic {
 runtime:{stage:string;revision:number;cycle:number;sourcePhase:string;sourceStatus:string;sourceRevision:number};
 source:{phase:string;status:string;revision:number;failure?:NonNullable<ReturnType<typeof readBlockedSourceFailure>>};
 journal:{generation:number;phase:string;operations:{kind:'write'|'refresh';step:string;outcome:string}[]};
 coordinator:{phase:string;generation:number};wake:{phase:string;stage:string;revision:number;cycle:number;dueAt:number};alarm:number|null;
}
export function liveStatusCheckpoint(error:unknown):string|undefined{
 if(!(error instanceof LiveStatusDiagnostic))return undefined;
 const descriptor=Object.getOwnPropertyDescriptor(error,'checkpoint');
 return descriptor&&Object.hasOwn(descriptor,'value')&&LIVE_STATUS_CHECKPOINTS.includes(descriptor.value)?descriptor.value:undefined;
}
export function liveStatusPhases(error:unknown):LivePhaseDiagnostic|undefined{
 if(!(error instanceof LiveStatusDiagnostic)||liveStatusCheckpoint(error)!=='source-checkpoint')return undefined;
 const descriptor=Object.getOwnPropertyDescriptor(error,'phases');
 return descriptor&&Object.hasOwn(descriptor,'value')?descriptor.value:undefined;
}
function fail():never{throw Error('Private live status unavailable');}
const integer=(x:unknown)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const date=(x:unknown)=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(x)&&Number.isFinite(Date.parse(x));
/** A mismatch is diagnostic only. Plan KIND and fixed target classification are
 * both returned: a source phase alone never establishes GET versus refresh. */
async function readLivePhases(ro:DurableSqlStorage,profile:RuntimeProfile,getAlarm:()=>Promise<number|null>):Promise<LivePhaseDiagnostic>{
 const read=(table:string)=>{const rows=ro.sql.exec<{document:string}>(`SELECT document FROM ${table} WHERE slot=1`).toArray();if(rows.length!==1||typeof rows[0]!.document!=='string'||rows[0]!.document.length>1_900_000)fail();return rows[0]!.document;};
 const capture=()=>['configured_runtime_v1','configured_canonical_cycle_v1','configured_compact_journal_v3','configured_compact_coordinator_v3','configured_wake_v1'].map(read);
 const before=capture(),alarm=await getAlarm(),s=JSON.parse(before[0]!),source=JSON.parse(before[1]!);
 const phases=['me','courses','groups','assignments','observations','submission','source_complete','finalized'],statuses=['ready','reading','source_complete','finalized'],stages=['source','course','coverage','assignment','finalization','next-cycle'];
 if(s.profileFingerprint!==profile.fingerprint||source.profileFingerprint!==profile.fingerprint||!stages.includes(s.stage)||!phases.includes(source.phase)||!phases.includes(s.source?.phase)||!statuses.includes(source.status)||!statuses.includes(s.source?.status)||
 ![s.revision,s.cycle,s.source?.revision,source.revision].every(integer)||alarm!==null&&!integer(alarm))fail();
 const journal=await new CompactConfiguredJournal(new ReadOnlyConfiguredJournalStorage(ro),profile).inspect(),gate=await new CompactConfiguredCoordinator(ro,profile,async()=>false).inspect(),wake=await new ConfiguredWakeDriver(ro,profile).inspectReadOnly();if(!wake)fail();
 if(!['empty','importing','ready','running','uncertain'].includes(gate.phase)||!integer(gate.generation)||!integer(journal.generation))fail();
 if(journal.active&&(!['admitted','uncertain','finalizing'].includes(journal.active.phase)||!Array.isArray(journal.active.plan)||journal.active.plan.length>20||!Array.isArray(journal.active.outcomes)||journal.active.outcomes.length>journal.active.plan.length||
  journal.active.plan.some(p=>!p||!['write','refresh'].includes(p.kind)||typeof p.targetId!=='string')||journal.active.outcomes.some(o=>!o||!['succeeded','uncertain'].includes(o.status))))fail();
 const step=(target:string)=>{const names:Record<string,string>={CF_source:'canvas-source',CF_canvas_oauth:'canvas-refresh',CF_course:'notion-course',CF_assignment:'notion-assignment',CF_coverage:'local-coverage',CF_finalization:'local-finalization',CF_next_cycle:'local-next-cycle'};return Object.hasOwn(names,target)?names[target]!:'unclassified';};
 const operations=journal.active?.plan.map((operation,index)=>({kind:operation.kind,step:step(operation.targetId),outcome:journal.active!.outcomes[index]?.status??'not-started'}))??[];
 const failure=operations.some(op=>op.step==='canvas-source'&&op.outcome==='uncertain')?readBlockedSourceFailure(ro,profile,source):null;
 if(!sameHistoricalDisposition(capture(),before)||await getAlarm()!==alarm||failure&&!sameHistoricalDisposition(readBlockedSourceFailure(ro,profile,source),failure))fail();
 return {runtime:{stage:s.stage,revision:s.revision,cycle:s.cycle,sourcePhase:s.source.phase,sourceStatus:s.source.status,sourceRevision:s.source.revision},source:{phase:source.phase,status:source.status,revision:source.revision,...(failure?{failure}:{})},
 journal:{generation:journal.generation,phase:journal.active?.phase??'idle',operations},coordinator:{phase:gate.phase,generation:gate.generation},wake:{phase:wake.phase,stage:wake.stage,revision:wake.revision,cycle:wake.cycle,dueAt:wake.dueAt},alarm};
}
export interface LiveStatus {
 status:'persisted-live-status';objectId:string;profileFingerprint:string;digest:string;
 state:'ready'|'in-progress-or-blocked';revision:number;cycle:number;completedNewCycles:number;
 stage:string;sourcePhase:string;pending:number;captured:number;acknowledged:number;deferred:number;
 currentRun:{id:number;status:'running'|'ok';startedAt:string;finishedAt:string|null;courses:number|null;assignments:number|null;pushed:number|null};
 latestCompletedNewRun:LiveStatus['currentRun']|null;
 wake:{phase:'ready'|'running';dueAt:number};alarm:number|null;
}
export async function readLiveStatus(storage:DurableSqlStorage&{getAlarm():Promise<number|null>},profile:RuntimeProfile,context:{objectId:string;snapshotDigest:string;cutoverReference:string;historicalDisposition?:HistoricalDisposition}):Promise<LiveStatus>{
 let checkpoint:typeof LIVE_STATUS_CHECKPOINTS[number]='namespace';
 let phases:LivePhaseDiagnostic|undefined;
 try{
 assertRuntimeProfile(profile);assertRuntimeNamespace(storage,true);
 const ro:DurableSqlStorage={sql:{exec:<T extends Record<string,string|number|null|ArrayBuffer>>(q:string,...v:(string|number|null)[])=>{
  if(!/^SELECT\b/i.test(q.trim())||q.includes(';'))fail();return storage.sql.exec<T>(q,...v);
 }},transactionSync:f=>f(),sync:async()=>fail()};
 const db=createDurableSqlDatabase(ro);
 const document=(name:string)=>{const rows=db.prepare(`SELECT document FROM ${name} WHERE slot=1`).all() as {document:string}[];if(rows.length!==1||typeof rows[0]!.document!=='string'||rows[0]!.document.length>1_900_000)fail();return rows[0]!.document;};
 const capture=()=>({runtime:document('configured_runtime_v1'),source:document('configured_canonical_cycle_v1'),journal:document('configured_compact_journal_v3'),gate:document('configured_compact_coordinator_v3'),wake:document('configured_wake_v1'),imported:document('canonical_import_v1'),runs:db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 2').all(),pending:db.prepare('SELECT COUNT(*) n FROM pending_assignment_projections').get() as {n:number}});
 checkpoint='capture';const before=capture();checkpoint='alarm';const alarm=await storage.getAlarm();if(alarm!==null&&!integer(alarm))fail();
 checkpoint='bindings';const s=JSON.parse(before.runtime),source=JSON.parse(before.source),imported=JSON.parse(before.imported);
 if(s.version!==1||s.profileFingerprint!==profile.fingerprint||s.cutoverReference!==context.cutoverReference||!sameHistoricalDisposition(s.historicalDisposition,context.historicalDisposition)||
 imported.schemaVersion!==1||imported.status!=='imported-unverified'||imported.profileFingerprint!==profile.fingerprint||imported.digest!==context.snapshotDigest||!integer(s.revision)||!integer(s.cycle)||
 !['source','course','coverage','assignment','finalization','next-cycle'].includes(s.stage)||!Array.isArray(s.entries)||s.entries.length>1000||!integer(before.pending.n))fail();
 checkpoint='source-checkpoint';if(!sameHistoricalDisposition(s.source,source)){
  try{phases=await readLivePhases(ro,profile,()=>storage.getAlarm());}catch{/* No trustworthy diagnostic snapshot. */}fail();
 }
 checkpoint='historical-rows';assertNoUnclassifiedRunning(db,profile,s.historicalDisposition,source.runId);
 checkpoint='journal';const journal=await new CompactConfiguredJournal(new ReadOnlyConfiguredJournalStorage(ro),profile).inspect();
 checkpoint='coordinator';const gate=await new CompactConfiguredCoordinator(ro,profile,async()=>false).inspect();
 checkpoint='wake';const wake=await new ConfiguredWakeDriver(ro,profile).inspectReadOnly();if(!wake)fail();
 checkpoint='source-shape';if(source.schemaVersion!==1||source.syntheticOnly!==false||source.profileFingerprint!==profile.fingerprint||!integer(source.runId)||source.runId<1||source.cycleId!==`CF_cycle_${s.cycle}`||
 !['me','courses','groups','assignments','observations','submission','source_complete','finalized'].includes(source.phase))fail();
 checkpoint='ready-coherence';const ready=gate.phase==='ready'&&gate.active===null&&journal.active===null&&wake.phase==='ready';
 if(ready&&(!gate.ready||gate.generation!==journal.generation||gate.ready.reference.journalGeneration!==journal.generation||gate.ready.reference.journalRootDigest!==journal.rootDigest||
 !sameHistoricalDisposition(gate.ready.terminal,journal.latestTerminal)||gate.ready.reference.cursorId!==`CF_runtime_${s.revision}`||gate.ready.receiptId!==s.receiptId||wake.cycle!==s.cycle||wake.stage!==s.stage))fail();
 const run=(r:any):LiveStatus['currentRun']=>{
  if(!r||!integer(r.id)||r.id<1||!['running','ok'].includes(r.status)||!date(r.started_at)||!(r.finished_at===null||date(r.finished_at))||r.error!==null||
   ![r.courses_seen,r.assignments_seen,r.changes_pushed].every(n=>n===null||integer(n))||r.status==='running'&&r.finished_at!==null||r.status==='ok'&&(r.finished_at===null||Date.parse(r.finished_at)<Date.parse(r.started_at)))fail();
  return {id:r.id,status:r.status,startedAt:r.started_at,finishedAt:r.finished_at,courses:r.courses_seen,assignments:r.assignments_seen,pushed:r.changes_pushed};
 };
 checkpoint='current-run';const current=run(before.runs[0]);if(current.id!==source.runId||current.startedAt!==source.startedAt||current.status!==(source.phase==='finalized'?'ok':'running'))fail();
 checkpoint='completed-run';let completed:LiveStatus['currentRun']|null=null,completedNewCycles=s.cycle;
 if(source.phase==='finalized'){
  if(!source.finalization||source.finalization.changesPushed!==current.pushed||source.coursesSeen!==current.courses||source.assignmentsSeen!==current.assignments||source.finalization.finishedAt!==current.finishedAt||ready&&!sameHistoricalDisposition(source.finalization.ready,gate.ready))fail();
  completed=current;completedNewCycles++;
 }else if(s.cycle>0){
  if(!s.archive||s.archive.cycles!==s.cycle)fail();completed=run(before.runs[1]);if(completed.status!=='ok'||completed.id!==s.archive.lastRunId||completed.id>=current.id)fail();
 }
 const acknowledged=s.entries.filter((e:any)=>e.outcome?.pushed===true).length,deferred=s.entries.filter((e:any)=>e.outcome?.pushed===false).length;
 checkpoint='stable-readback';if(!sameHistoricalDisposition(capture(),before)||await storage.getAlarm()!==alarm)fail();
 return {status:'persisted-live-status',objectId:context.objectId,profileFingerprint:profile.fingerprint,digest:context.snapshotDigest,state:ready?'ready':'in-progress-or-blocked',revision:s.revision,cycle:s.cycle,completedNewCycles,stage:s.stage,sourcePhase:source.phase,pending:before.pending.n,captured:s.entries.length,acknowledged,deferred,currentRun:current,latestCompletedNewRun:completed,wake:{phase:wake.phase,dueAt:wake.dueAt},alarm};
 }catch{throw new LiveStatusDiagnostic(checkpoint,phases);}
}
