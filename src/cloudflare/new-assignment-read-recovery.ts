/** One-use read-only proof of an uncertain NEW assignment projection. No mutation
 * replay, provider writes, credential refresh or alarm arming. Exclusive DO control required. */
import type {RuntimeProfile} from './runtime-profile.js';
import type {DurableSqlStorage} from './sqlite-storage.js';
import type {ConfiguredCredentialOwner} from './configured-auth.js';
import type {InitialIdentityRecoveryContext} from './initial-identity-recovery-plan.js';
import {ConfiguredCanonicalCycle} from './canonical-cycle.js';
import {createDurableSqlDatabase} from './canonical-sql.js';
import {exportCanonicalState,canonicalTransferDigest} from './canonical-transfer.js';
import {sameHistoricalDisposition as same,assertNoUnclassifiedRunning} from './historical-disposition.js';
import {configuredJournalBinding,configuredPlanDigest,configuredTriggerId} from './compact-journal.js';
import type {AssignmentRow,PendingProjection} from '../store/core.js';
import {notionId} from './runtime-profile.js';
import type {StoreDependencies} from '../store/core.js';
export type NewAssignmentReadRecoveryStorage=DurableSqlStorage&{get<T>(key:string):Promise<T|undefined>;getAlarm():Promise<number|null>};
export interface NewAssignmentReadRecoveryContext extends InitialIdentityRecoveryContext {expectedRunId:number;expectedRuntimeRevision:number;expectedAssignmentId:number;expectedPendingRevision:string}
const TABLE='new_assignment_read_recovery_v1';
const names={runtime:'configured_runtime_v1',source:'configured_canonical_cycle_v1',journal:'configured_compact_journal_v3',gate:'configured_compact_coordinator_v3',wake:'configured_wake_v1',credentials:'configured_credentials_v1',imported:'canonical_import_v1'};
const fail=():never=>{throw Error('New assignment read recovery refused; original evidence retained');};
const stable=(x:any):string=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?`[${x.map(stable).join(',')}]`:`{${Object.keys(x).sort().map(k=>`${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}`;
const hash=async(s:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
const integer=(n:any)=>Number.isSafeInteger(n)&&n>=0&&n<Number.MAX_SAFE_INTEGER-10;
const hex=(s:any)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const dependencies:StoreDependencies={now:()=>new Date(0).toISOString(),randomUUID:()=>{throw Error('Read-only inspection');}};
function capture(storage:DurableSqlStorage){return Object.fromEntries(Object.entries(names).map(([key,table])=>{const rows=storage.sql.exec<{document:string}>(`SELECT document FROM ${table} WHERE slot=1`).toArray();if(rows.length!==1)fail();return[key,rows[0]!.document];}));}
function canonicalRows(storage:DurableSqlStorage){return JSON.stringify(['meta','sync_runs','courses','assignments','snapshots','pending_assignment_projections','sqlite_sequence'].map(t=>[t,storage.sql.exec(`SELECT * FROM ${t} ORDER BY 1`).toArray()]));}
export async function prepareNewAssignmentReadRecoveryPlan(storage:NewAssignmentReadRecoveryStorage,profile:RuntimeProfile,context:NewAssignmentReadRecoveryContext){
 if(!hex(context.objectId)||!hex(context.snapshotDigest)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(context.cutoverReference))fail();
 const original=capture(storage),s=JSON.parse(original.runtime!),source=JSON.parse(original.source!),j=JSON.parse(original.journal!),g=JSON.parse(original.gate!),w=JSON.parse(original.wake!),auth=JSON.parse(original.credentials!),imported=JSON.parse(original.imported!);
 if(s.version!==1||s.profileFingerprint!==profile.fingerprint||s.stage!=='assignment'||s.revision!==context.expectedRuntimeRevision||s.source?.runId!==context.expectedRunId||!integer(s.revision)||!integer(s.cycle)||s.cutoverReference!==context.cutoverReference||!same(s.historicalDisposition,context.historicalDisposition)||!Array.isArray(s.courses)||!Array.isArray(s.entries)||s.coverageCaptured!==true)fail();
 if(!s.source||s.source.status!=='source_complete'||s.source.phase!=='source_complete'||!same(source,s.source))fail();
 const seen=new Set<number>();for(const mapped of s.courses){if(!source.courses.some((c:any)=>c.id===mapped.row?.canvas_id)||seen.has(mapped.row.canvas_id)||!same(storage.sql.exec('SELECT * FROM courses WHERE canvas_id=?',mapped.row.canvas_id).toArray()[0],mapped.row)||!hex(mapped.evidenceDigest))fail();notionId(mapped.pageId);seen.add(mapped.row.canvas_id);}
 if(s.courses.length!==source.courses.length)fail();
 const unresolved=s.entries.filter((e:any)=>e.outcome===null);if(unresolved.length!==1)fail();
 const entry=unresolved[0],index=s.entries.indexOf(entry);
 if(entry.row?.canvas_id!==context.expectedAssignmentId||entry.pending?.revision!==context.expectedPendingRevision||entry.pending.assignment_id!==entry.row.canvas_id||entry.pending.is_new!==1||entry.row.pruned_at!=null)fail();
 for(const e of s.entries){if(!same(storage.sql.exec('SELECT * FROM assignments WHERE canvas_id=?',e.row.canvas_id).toArray()[0],e.row)||!same(storage.sql.exec('SELECT * FROM pending_assignment_projections WHERE assignment_id=?',e.row.canvas_id).toArray()[0]??null,e.outcome?.pushed?null:e.pending))fail();}
 const scoped=source.courses.flatMap((c:any)=>storage.sql.exec('SELECT p.* FROM pending_assignment_projections p JOIN assignments a ON a.canvas_id=p.assignment_id WHERE a.course_id=? ORDER BY p.assignment_id',c.id).toArray()).sort((a:any,b:any)=>a.assignment_id-b.assignment_id);
 if(!same(scoped,s.entries.filter((e:any)=>!e.outcome?.pushed).map((e:any)=>e.pending).sort((a:any,b:any)=>a.assignment_id-b.assignment_id)))fail();
 const course=s.courses.find((c:any)=>c.row.canvas_id===entry.row.course_id);if(!course)fail();
 const checked=await new ConfiguredCanonicalCycle(storage,dependencies,profile).inspect();if(!same(checked,source))fail();
 const db=createDurableSqlDatabase(storage);assertNoUnclassifiedRunning(db,profile,context.historicalDisposition,source.runId);
 const run=db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get() as any;
 if(!run||run.id!==source.runId||run.started_at!==source.startedAt||run.status!=='running'||run.error!==null||run.finished_at!==null)fail();
 if(imported.schemaVersion!==1||imported.status!=='imported-unverified'||imported.digest!==context.snapshotDigest||imported.profileFingerprint!==profile.fingerprint)fail();
 const n=s.revision,binding=configuredJournalBinding(profile),triggerId=configuredTriggerId(profile,n);
 const operation={kind:'write' as const,targetId:'CF_assignment',requestDigest:await hash(stable({profile:profile.fingerprint,state:s}))},planDigest=await configuredPlanDigest(profile,n,[operation]);
 if(!g.ready||g.ready.receiptId!==s.receiptId||g.ready.reference.artifactId!=='CF_canonical_import'||g.ready.reference.artifactDigest!==context.snapshotDigest||g.ready.reference.cursorId!==`CF_runtime_${n}`||g.ready.reference.journalGeneration!==n||g.ready.reference.journalRootDigest!==j.rootDigest||!same(g.ready.terminal,j.latestTerminal))fail();
 if(!same(j,{schemaVersion:3,runtimeFingerprint:profile.fingerprint,binding,generation:n,rootDigest:j.rootDigest,latestTerminal:j.latestTerminal,active:{generation:n,triggerId,planDigest,phase:'uncertain',plan:[operation],outcomes:[{status:'uncertain'}]}})||!hex(j.rootDigest))fail();
 if(!same(g,{schemaVersion:3,runtimeFingerprint:profile.fingerprint,binding,generation:n,phase:'uncertain',ready:g.ready,active:{kind:'run',triggerId,expected:g.ready.reference,importReference:null,nextCursorId:`CF_runtime_${n+1}`,planDigest,plan:[operation]}}))fail();
 if(!same(w,{mode:'configured',profileFingerprint:profile.fingerprint,revision:n,cycle:s.cycle,stage:'assignment',phase:'running',dueAt:w.dueAt})||!integer(w.dueAt))fail();
 if(auth.schemaVersion!==1||auth.profileFingerprint!==profile.fingerprint||auth.keyVersion!==context.keyVersion||auth.phase!=='ready'||!integer(auth.generation)||typeof auth.iv!=='string'||typeof auth.ciphertext!=='string')fail();
 const provision=await storage.get<any>('private-provisioning-claim-v1'),activation=await storage.get<any>('private-activation-claim-v1');
 if(provision?.phase!=='complete'||provision.digest!==context.snapshotDigest||activation?.phase!=='claimed'||activation.digest!==context.snapshotDigest||await storage.getAlarm()!==null)fail();
 const canonical=await exportCanonicalState(db,profile),rows=canonicalRows(storage);
 const evidenceDigests=Object.fromEntries(await Promise.all(Object.entries(original).map(async([k,v])=>[k,await hash(v)])));
 const plan={version:1,kind:'new-assignment-read-recovery',originalOutcome:'unresolved',objectId:context.objectId,snapshotDigest:context.snapshotDigest,cutoverReference:context.cutoverReference,profileFingerprint:profile.fingerprint,runId:source.runId,cycleId:source.cycleId,assignmentId:entry.row.canvas_id,pendingRevision:entry.pending.revision,entryIndex:index,entryDigest:await hash(stable(entry)),courseDigest:await hash(stable(course)),runtimeRevision:n,sourceRevision:source.revision,authGeneration:auth.generation,keyVersion:context.keyVersion,canonicalDigest:canonical.digest,evidenceDigests,claimDigest:await hash(stable({provision,activation}))};
 const result={...plan,planDigest:await hash(stable(plan))};
 if(!same(await storage.get('private-provisioning-claim-v1'),provision)||!same(await storage.get('private-activation-claim-v1'),activation)||await storage.getAlarm()!==null||(await exportCanonicalState(db,profile)).digest!==canonical.digest||canonicalRows(storage)!==rows||!same(capture(storage),original))fail();
 Object.freeze(result.evidenceDigests);return Object.freeze(result);
}
const capabilities=new WeakMap<object,{storage:DurableSqlStorage;fingerprint:string;verify:()=>Promise<void>;generation:number;row:AssignmentRow;pending:PendingProjection;coursePageId:string;courseLabel:string}>();
export async function consumeNewAssignmentReadRecoveryContext(context:object,storage:DurableSqlStorage,profile:RuntimeProfile){const c=capabilities.get(context);if(!c||c.storage!==storage||c.fingerprint!==profile.fingerprint)fail();capabilities.delete(context);await c!.verify();return{verify:c!.verify,generation:c!.generation,row:structuredClone(c!.row),pending:structuredClone(c!.pending),coursePageId:c!.coursePageId,courseLabel:c!.courseLabel};}
export async function executeNewAssignmentReadRecovery(storage:NewAssignmentReadRecoveryStorage,profile:RuntimeProfile,context:NewAssignmentReadRecoveryContext,owner:ConfiguredCredentialOwner,input:{planDigest:string;authorizationReference:string},options:{fetch:typeof fetch;now:()=>number;assertAuthorized?:()=>void}){
 if(!hex(input.planDigest)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(input.authorizationReference))fail();
 const plan=await prepareNewAssignmentReadRecoveryPlan(storage,profile,context);if(plan.planDigest!==input.planDigest)fail();
 const original=capture(storage),rows=canonicalRows(storage),claim={version:1,phase:'claimed',plan,authorizationReference:input.authorizationReference,originalOutcome:'unresolved'};
 const claimJson=JSON.stringify(claim),readClaim=()=>storage.sql.exec<{document:string}>(`SELECT document FROM ${TABLE} WHERE plan_digest=? AND name='claim'`,plan.planDigest).toArray()[0]?.document;
 options.assertAuthorized?.();
 storage.transactionSync(()=>{if(!same(capture(storage),original)||canonicalRows(storage)!==rows)fail();storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${TABLE}(plan_digest TEXT NOT NULL,name TEXT NOT NULL,document TEXT NOT NULL,PRIMARY KEY(plan_digest,name))`);if(readClaim()!==undefined)fail();for(const[name,document]of [['claim',claimJson],...Object.entries(original)]){if(new TextEncoder().encode(document!).length>1_900_000)fail();storage.sql.exec(`INSERT INTO ${TABLE} VALUES(?,?,?)`,plan.planDigest,name!,document!);}});
 await storage.sync();
 const verify=async()=>{options.assertAuthorized?.();if(readClaim()!==claimJson||(await prepareNewAssignmentReadRecoveryPlan(storage,profile,context)).planDigest!==plan.planDigest)fail();};
 await verify();const state=JSON.parse(original.runtime!),entry=state.entries[plan.entryIndex],course=state.courses.find((c:any)=>c.row.canvas_id===entry.row.course_id);
 const capability=Object.freeze({});capabilities.set(capability,{storage,fingerprint:profile.fingerprint,verify,generation:plan.authGeneration,row:entry.row,pending:entry.pending,coursePageId:course.pageId,courseLabel:course.row.course_code?.trim()||course.row.name});
 let result:Awaited<ReturnType<ConfiguredCredentialOwner['recoverNewAssignmentReadOnly']>>;
 try{result=await owner.recoverNewAssignmentReadOnly(capability,options);}finally{capabilities.delete(capability);}
 const diag=result.diagnostic,success=!!result.proof&&diag.requestsUsed>=5&&diag.requestsUsed===diag.requestsCompleted&&diag.requestsActive===0&&!diag.unresolved&&diag.firstFailure===null;
 const proofReceipt={version:1,phase:success?'verified':'failed',originalOutcome:'unresolved',proof:result.proof,diagnostic:diag,planDigest:plan.planDigest};
 // Durable evidence survives a lost publication/authorization acknowledgment.
 storage.transactionSync(()=>{if(readClaim()!==claimJson)fail();storage.sql.exec(`INSERT INTO ${TABLE} VALUES(?,?,?)`,plan.planDigest,'proof',JSON.stringify(proofReceipt));});await storage.sync();
 if(!success)return{phase:'failed' as const,diagnostic:diag};
 const proof=result.proof!;
 if(proof.evidence.profileFingerprint!==profile.fingerprint||proof.evidence.canvasId!==plan.assignmentId||notionId(proof.pageId)!==proof.evidence.pageId||proof.evidence.frozen||!same(capture(storage),original)||canonicalRows(storage)!==rows)fail();
 await verify();
 const evidenceDigest=await hash(stable(proof.evidence));
 const beforeCanonical=await exportCanonicalState(createDurableSqlDatabase(storage),profile);if(beforeCanonical.digest!==plan.canonicalDigest)fail();
 const afterDocument=JSON.parse(beforeCanonical.document),pendingTable=afterDocument.tables.find((t:any)=>t.name==='pending_assignment_projections');
 if(pendingTable.rows.filter((r:any[])=>r[0]===plan.assignmentId&&r[1]===plan.pendingRevision).length!==1)fail();
 pendingTable.rows=pendingTable.rows.filter((r:any[])=>!(r[0]===plan.assignmentId&&r[1]===plan.pendingRevision));
 const canonicalAfterDigest=await canonicalTransferDigest(JSON.stringify(afterDocument));
 const audit={version:1,kind:'new-assignment-read-reconciled',planDigest:plan.planDigest,authorizationReference:input.authorizationReference,originalOutcome:'unresolved',historicalHumanPreservation:'unproven',proofDigest:await hash(stable(proofReceipt)),entryDigest:plan.entryDigest,canonicalAfterDigest};
 const auditDigest=await hash(stable({claim,original,audit}));
 const s=JSON.parse(original.runtime!),j=JSON.parse(original.journal!),g=JSON.parse(original.gate!),w=JSON.parse(original.wake!);
 const summary={generation:plan.runtimeRevision,triggerId:j.active.triggerId,planDigest:j.active.planDigest,receiptDigest:await hash(stable(audit)),resolution:{kind:'new-assignment-read-reconciled',auditDigest}};
 const terminal={...summary,rootDigest:await hash(stable({schema:'configured-new-assignment-read-reconciliation-v1',previousRoot:j.rootDigest,terminal:summary}))};
 const entries=structuredClone(s.entries);entries[plan.entryIndex].outcome={pageId:proof.pageId,pushed:true,evidenceDigest};
 const revision=plan.runtimeRevision+1,stage=entries.every((e:any)=>e.outcome!==null)?'finalization':'assignment',receiptId=`CF_new_assignment_reconciled_${auditDigest}`,now=options.now();if(!integer(now))fail();
 const writes={runtime:{...s,revision,stage,receiptId,entries},journal:{...j,generation:revision,rootDigest:terminal.rootDigest,latestTerminal:terminal,active:null},gate:{...g,generation:revision,phase:'ready',active:null,ready:{reference:{...g.ready.reference,cursorId:`CF_runtime_${revision}`,journalGeneration:revision,journalRootDigest:terminal.rootDigest},terminal,receiptId}},wake:{...w,revision,stage,phase:'ready',dueAt:now+60000}};
 options.assertAuthorized?.();
 storage.transactionSync(()=>{if(readClaim()!==claimJson||!same(capture(storage),original)||canonicalRows(storage)!==rows)fail();storage.sql.exec('DELETE FROM pending_assignment_projections WHERE assignment_id=? AND revision=?',plan.assignmentId,plan.pendingRevision);if(storage.sql.exec('SELECT * FROM pending_assignment_projections WHERE assignment_id=?',plan.assignmentId).toArray().length)fail();storage.sql.exec(`INSERT INTO ${TABLE} VALUES(?,?,?)`,plan.planDigest,'result',JSON.stringify({...audit,phase:'reconciled',auditDigest}));for(const[key,value]of Object.entries(writes)){const document=JSON.stringify(value);if(new TextEncoder().encode(document).length>1_900_000)fail();storage.sql.exec(`INSERT INTO ${TABLE} VALUES(?,?,?)`,plan.planDigest,`verified-${key}`,document);storage.sql.exec(`UPDATE ${names[key as keyof typeof names]} SET document=? WHERE slot=1`,document);}});
 await storage.sync();return{phase:'reconciled' as const,auditDigest,originalOutcome:'unresolved',runtimeRevision:revision,diagnostic:diag};
}
export async function verifyNewAssignmentReadRecoveryResume(storage:NewAssignmentReadRecoveryStorage,profile:RuntimeProfile,context:NewAssignmentReadRecoveryContext,input:{planDigest:string;auditDigest:string}){
 if(!hex(input.planDigest)||!hex(input.auditDigest))fail();
 const get=(name:string)=>{const rows=storage.sql.exec<{document:string}>(`SELECT document FROM ${TABLE} WHERE plan_digest=? AND name=?`,input.planDigest,name).toArray();if(rows.length!==1)fail();return rows[0]!.document;};
 const claim=JSON.parse(get('claim')),result=JSON.parse(get('result')),proof=JSON.parse(get('proof')),plan=claim.plan;
 if(claim.phase!=='claimed'||plan.planDigest!==input.planDigest||plan.profileFingerprint!==profile.fingerprint||plan.objectId!==context.objectId||plan.snapshotDigest!==context.snapshotDigest||plan.cutoverReference!==context.cutoverReference||plan.runId!==context.expectedRunId||plan.runtimeRevision!==context.expectedRuntimeRevision||plan.assignmentId!==context.expectedAssignmentId||plan.pendingRevision!==context.expectedPendingRevision||plan.keyVersion!==context.keyVersion||result.phase!=='reconciled'||result.auditDigest!==input.auditDigest||result.originalOutcome!=='unresolved'||proof.phase!=='verified')fail();
 const {planDigest:_planDigest,...planBody}=plan;if(await hash(stable(planBody))!==input.planDigest)fail();
 const original=Object.fromEntries(Object.keys(names).map(k=>[k,get(k)])),current=capture(storage);
 for(const key of ['runtime','journal','gate','wake'])if(current[key]!==get(`verified-${key}`))fail();
 for(const key of ['source','credentials','imported'])if(current[key]!==original[key])fail();
 const {phase:_phase,auditDigest:_digest,...audit}=result;
 if(await hash(stable({claim,original,audit}))!==input.auditDigest||await hash(stable(proof))!==result.proofDigest)fail();
 const runtime=JSON.parse(current.runtime!),gate=JSON.parse(current.gate!),journal=JSON.parse(current.journal!),wake=JSON.parse(current.wake!);
 if(runtime.cutoverReference!==context.cutoverReference||!same(runtime.historicalDisposition,context.historicalDisposition)||runtime.revision!==plan.runtimeRevision+1||gate.phase!=='ready'||gate.active!==null||journal.active!==null||wake.phase!=='ready'||wake.revision!==runtime.revision||gate.ready.reference.journalGeneration!==runtime.revision||journal.generation!==runtime.revision||gate.ready.reference.journalRootDigest!==journal.rootDigest||!same(gate.ready.terminal,journal.latestTerminal)||gate.ready.terminal.resolution?.auditDigest!==input.auditDigest||gate.ready.receiptId!==runtime.receiptId||gate.ready.reference.cursorId!==`CF_runtime_${runtime.revision}`)fail();
 const provision=await storage.get('private-provisioning-claim-v1'),activation=await storage.get('private-activation-claim-v1');if(await hash(stable({provision,activation}))!==plan.claimDigest)fail();
 const db=createDurableSqlDatabase(storage);if((await exportCanonicalState(db,profile)).digest!==result.canonicalAfterDigest||await storage.getAlarm()!==null||!same(capture(storage),current))fail();
 return{dueAt:wake.dueAt};
}
