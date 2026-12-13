/** Explicit one-use assignments/groups GET recovery. Exclusive DO control is
 * required throughout. Never refreshes, observes, projects, or arms an alarm. */
import type {RuntimeProfile} from './runtime-profile.js';
import type {DurableSqlStorage} from './sqlite-storage.js';
import type {ConfiguredCredentialOwner} from './configured-auth.js';
import type {InitialIdentityRecoveryContext} from './initial-identity-recovery-plan.js';
import {ConfiguredCanonicalCycle} from './canonical-cycle.js';
import {createDurableSqlDatabase} from './canonical-sql.js';
import {exportCanonicalState} from './canonical-transfer.js';
import {sameHistoricalDisposition as same,assertNoUnclassifiedRunning} from './historical-disposition.js';
import {configuredJournalBinding,configuredPlanDigest,configuredTriggerId} from './compact-journal.js';
import type {StoreDependencies} from '../store/core.js';
export type SourceReadRecoveryStorage=DurableSqlStorage&{get<T>(key:string):Promise<T|undefined>;getAlarm():Promise<number|null>};
const TABLE='source_list_read_recovery_v1';
const names={runtime:'configured_runtime_v1',source:'configured_canonical_cycle_v1',journal:'configured_compact_journal_v3',gate:'configured_compact_coordinator_v3',wake:'configured_wake_v1',credentials:'configured_credentials_v1',imported:'canonical_import_v1'};
const fail=():never=>{throw Error('Source list read recovery refused; original evidence retained');};
const stable=(x:any):string=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?`[${x.map(stable).join(',')}]`:`{${Object.keys(x).sort().map(k=>`${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}`;
const hash=async(s:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
const integer=(n:any)=>Number.isSafeInteger(n)&&n>=0&&n<Number.MAX_SAFE_INTEGER-10;
const hex=(s:any)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const dependencies:StoreDependencies={now:()=>new Date(0).toISOString(),randomUUID:()=>{throw Error('Read-only inspection');}};
function capture(storage:DurableSqlStorage){return Object.fromEntries(Object.entries(names).map(([key,table])=>{const rows=storage.sql.exec<{document:string}>(`SELECT document FROM ${table} WHERE slot=1`).toArray();if(rows.length!==1)fail();return[key,rows[0]!.document];}));}
function canonicalRows(storage:DurableSqlStorage){return JSON.stringify(['meta','sync_runs','courses','assignments','snapshots','pending_assignment_projections','sqlite_sequence'].map(t=>[t,storage.sql.exec(`SELECT * FROM ${t} ORDER BY 1`).toArray()]));}
export async function prepareSourceReadRecoveryPlan(storage:SourceReadRecoveryStorage,profile:RuntimeProfile,context:InitialIdentityRecoveryContext){
 if(!hex(context.objectId)||!hex(context.snapshotDigest)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(context.cutoverReference))fail();
 const original=capture(storage),s=JSON.parse(original.runtime!),source=JSON.parse(original.source!),j=JSON.parse(original.journal!),g=JSON.parse(original.gate!),w=JSON.parse(original.wake!),auth=JSON.parse(original.credentials!),imported=JSON.parse(original.imported!);
 if(s.version!==1||s.profileFingerprint!==profile.fingerprint||s.stage!=='source'||!integer(s.revision)||!integer(s.cycle)||s.cutoverReference!==context.cutoverReference||!same(s.historicalDisposition,context.historicalDisposition)||!same(s.courses,[])||!same(s.entries,[])||s.coverageCaptured!==false)fail();
 if(!s.source?.page||typeof s.source.page.nextUrl!=='string'||s.source.status!=='ready'||!['groups','assignments'].includes(s.source.phase)||!integer(s.source.revision)||!same(source,{...s.source,status:'reading',revision:s.source.revision+1}))fail();
 const checked=await new ConfiguredCanonicalCycle(storage,dependencies,profile).inspect();if(!same(checked,source))fail();
 const db=createDurableSqlDatabase(storage);assertNoUnclassifiedRunning(db,profile,context.historicalDisposition,source.runId);
 const run=db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get() as any;
 if(!run||run.id!==source.runId||run.started_at!==source.startedAt||run.status!=='running'||run.error!==null||run.finished_at!==null)fail();
 if(imported.schemaVersion!==1||imported.status!=='imported-unverified'||imported.digest!==context.snapshotDigest||imported.profileFingerprint!==profile.fingerprint)fail();
 const n=s.revision,binding=configuredJournalBinding(profile),triggerId=configuredTriggerId(profile,n);
 const operation={kind:'write' as const,targetId:'CF_source',requestDigest:await hash(stable({profile:profile.fingerprint,state:s}))},planDigest=await configuredPlanDigest(profile,n,[operation]);
 if(!g.ready||g.ready.receiptId!==s.receiptId||g.ready.reference.artifactId!=='CF_canonical_import'||g.ready.reference.artifactDigest!==context.snapshotDigest||g.ready.reference.cursorId!==`CF_runtime_${n}`||g.ready.reference.journalGeneration!==n||g.ready.reference.journalRootDigest!==j.rootDigest||!same(g.ready.terminal,j.latestTerminal))fail();
 if(!same(j,{schemaVersion:3,runtimeFingerprint:profile.fingerprint,binding,generation:n,rootDigest:j.rootDigest,latestTerminal:j.latestTerminal,active:{generation:n,triggerId,planDigest,phase:'uncertain',plan:[operation],outcomes:[{status:'uncertain'}]}})||!hex(j.rootDigest))fail();
 if(!same(g,{schemaVersion:3,runtimeFingerprint:profile.fingerprint,binding,generation:n,phase:'uncertain',ready:g.ready,active:{kind:'run',triggerId,expected:g.ready.reference,importReference:null,nextCursorId:`CF_runtime_${n+1}`,planDigest,plan:[operation]}}))fail();
 if(!same(w,{mode:'configured',profileFingerprint:profile.fingerprint,revision:n,cycle:s.cycle,stage:'source',phase:'running',dueAt:w.dueAt})||!integer(w.dueAt))fail();
 if(auth.schemaVersion!==1||auth.profileFingerprint!==profile.fingerprint||auth.keyVersion!==context.keyVersion||auth.phase!=='ready'||!integer(auth.generation)||typeof auth.iv!=='string'||typeof auth.ciphertext!=='string')fail();
 const provision=await storage.get<any>('private-provisioning-claim-v1'),activation=await storage.get<any>('private-activation-claim-v1');
 if(provision?.phase!=='complete'||provision.digest!==context.snapshotDigest||activation?.phase!=='claimed'||activation.digest!==context.snapshotDigest||await storage.getAlarm()!==null)fail();
 const canonical=await exportCanonicalState(db,profile),rows=canonicalRows(storage);
 const evidenceDigests=Object.fromEntries(await Promise.all(Object.entries(original).map(async([k,v])=>[k,await hash(v)])));
 const plan={version:1,kind:'source-list-read-recovery',originalOutcome:'unresolved',objectId:context.objectId,profileFingerprint:profile.fingerprint,runId:source.runId,cycleId:source.cycleId,phase:source.phase,runtimeRevision:n,sourceRevision:source.revision,authGeneration:auth.generation,keyVersion:context.keyVersion,canonicalDigest:canonical.digest,evidenceDigests,claimDigest:await hash(stable({provision,activation})),request:{method:'GET',url:source.page.nextUrl??source.page.initialUrl}};
 const result={...plan,planDigest:await hash(stable(plan))};
 if(!same(await storage.get('private-provisioning-claim-v1'),provision)||!same(await storage.get('private-activation-claim-v1'),activation)||await storage.getAlarm()!==null||(await exportCanonicalState(db,profile)).digest!==canonical.digest||canonicalRows(storage)!==rows||!same(capture(storage),original))fail();
 Object.freeze(result.request);Object.freeze(result.evidenceDigests);return Object.freeze(result);
}
const capabilities=new WeakMap<object,{storage:DurableSqlStorage;fingerprint:string;verify:()=>Promise<void>;generation:number;expected:{cycleId:string;revision:number}}>();
/** Explicit owner-authorized supersession of a completed, failed recovery GET.
 * No provider calls or credential changes. The next ordinary admitted wake owns
 * refresh and acquisition. Preserve both failed attempts; never acknowledge them
 * as successful and never admit Notion, observation, or unsettled requests here.
 * Caller must exclusively serialize control and recurring work. */
export async function authorizeFailedSourceReadRetry(storage:SourceReadRecoveryStorage,profile:RuntimeProfile,context:InitialIdentityRecoveryContext,input:{failedPlanDigest:string;authorizationReference:string;now:number}){
 if(!hex(input.failedPlanDigest)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(input.authorizationReference)||!integer(input.now)||input.now>Number.MAX_SAFE_INTEGER-5000)fail();
 const saved=(name:string)=>{const rows=storage.sql.exec<{document:string}>(`SELECT document FROM ${TABLE} WHERE plan_digest=? AND name=?`,input.failedPlanDigest,name).toArray();if(rows.length!==1)fail();return rows[0]!.document;};
 const claimJson=saved('claim'),resultJson=saved('result'),claim=JSON.parse(claimJson),result=JSON.parse(resultJson);
 const diagnostic=result.diagnostic;
 if(claim.phase!=='claimed'||claim.originalOutcome!=='unresolved'||claim.plan?.planDigest!==input.failedPlanDigest||result.phase!=='failed'||result.originalOutcome!=='unresolved'||result.horizonExpired!==true||
 !same(diagnostic,{requestsUsed:1,requestsCompleted:1,requestsActive:0,unresolved:true,firstFailure:{code:'response',operationKind:'read',httpStatusClass:4}}))fail();
 const original=Object.fromEntries(Object.keys(names).map(k=>[k,saved(k)])),current=capture(storage),source=JSON.parse(current.source!),oldSource=JSON.parse(original.source!);
 if(!same({...current,source:original.source},original)||!same(source,{...oldSource,revision:oldSource.revision+1})||source.status!=='reading')fail();
 // Validate the original authority with its exact retained checkpoint, while
 // reading current canonical rows and actual alarm/claims. No evidence edits.
 const overlay:SourceReadRecoveryStorage={...storage,sql:{exec(query,...params){
  const entry=Object.entries(names).find(([,table])=>query===`SELECT document FROM ${table} WHERE slot=1`);
  if(entry)return {toArray:()=>[{document:original[entry[0]]}] as any};
  return storage.sql.exec(query,...params);
 }},transactionSync:f=>storage.transactionSync(f),sync:()=>storage.sync(),get:k=>storage.get(k),getAlarm:()=>storage.getAlarm()};
 const plan=await prepareSourceReadRecoveryPlan(overlay,profile,context);
 if(!same(plan,claim.plan))fail();
 const rows=canonicalRows(storage),s=JSON.parse(current.runtime!),j=JSON.parse(current.journal!),g=JSON.parse(current.gate!),w=JSON.parse(current.wake!);
 const nextSource={...source,status:'ready',revision:source.revision+1};
 const audit={version:1,kind:'source-list-read-retry-authorized',originalOutcome:'unresolved',authorizationReference:input.authorizationReference,authorizedAt:input.now,failedPlanDigest:input.failedPlanDigest,claim:claimJson,result:resultJson,original,current};
 const auditJson=stable(audit),auditDigest=await hash(auditJson);
 if(new TextEncoder().encode(auditJson).length>1_900_000)fail();
 const summary={generation:s.revision,triggerId:j.active.triggerId,planDigest:j.active.planDigest,receiptDigest:await hash(stable({auditDigest,originalOutcome:'unresolved'})),resolution:{kind:'source-list-read-retry-authorized',auditDigest}};
 const terminal={...summary,rootDigest:await hash(stable({schema:'configured-source-list-read-retry-v1',previousRoot:j.rootDigest,terminal:summary}))};
 const revision=s.revision+1,receiptId=`CF_source_retry_${auditDigest}`;
 const writes={source:nextSource,runtime:{...s,revision,receiptId,source:nextSource},journal:{...j,generation:revision,rootDigest:terminal.rootDigest,latestTerminal:terminal,active:null},gate:{...g,generation:revision,phase:'ready',active:null,ready:{reference:{...g.ready.reference,cursorId:`CF_runtime_${revision}`,journalGeneration:revision,journalRootDigest:terminal.rootDigest},terminal,receiptId}},wake:{...w,revision,phase:'ready',dueAt:input.now+5000}};
 if(await storage.getAlarm()!==null)fail();
 storage.transactionSync(()=>{
  if(!same(capture(storage),current)||canonicalRows(storage)!==rows||saved('claim')!==claimJson||saved('result')!==resultJson)fail();
  storage.sql.exec('CREATE TABLE IF NOT EXISTS source_failed_read_retry_v1 (plan_digest TEXT PRIMARY KEY, document TEXT NOT NULL)');
  storage.sql.exec('INSERT INTO source_failed_read_retry_v1 VALUES (?,?)',input.failedPlanDigest,auditJson);
  for(const[key,value]of Object.entries(writes))storage.sql.exec(`UPDATE ${names[key as keyof typeof names]} SET document=? WHERE slot=1`,JSON.stringify(value));
 });
 await storage.sync();
 return {auditDigest,runtimeRevision:revision,sourceRevision:nextSource.revision,dueAt:input.now+5000};
}
export async function consumeSourceReadRecoveryContext(context:object,storage:DurableSqlStorage,profile:RuntimeProfile){const c=capabilities.get(context);if(!c||c.storage!==storage||c.fingerprint!==profile.fingerprint)fail();capabilities.delete(context);await c!.verify();return{verify:c!.verify,generation:c!.generation,expected:c!.expected};}
export async function executeSourceReadRecovery(storage:SourceReadRecoveryStorage,profile:RuntimeProfile,context:InitialIdentityRecoveryContext,owner:ConfiguredCredentialOwner,input:{planDigest:string;authorizationReference:string},options:{fetch:typeof fetch;now:()=>number;dependencies:StoreDependencies;assertAuthorized?:()=>void}){
 if(!hex(input.planDigest)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(input.authorizationReference))fail();
 const plan=await prepareSourceReadRecoveryPlan(storage,profile,context);if(plan.planDigest!==input.planDigest)fail();
 const original=capture(storage),rows=canonicalRows(storage),claim={version:1,phase:'claimed',plan,authorizationReference:input.authorizationReference,originalOutcome:'unresolved'};
 const claimJson=JSON.stringify(claim);const readClaim=()=>storage.sql.exec<{document:string}>(`SELECT document FROM ${TABLE} WHERE plan_digest=? AND name='claim'`,plan.planDigest).toArray()[0]?.document;
 options.assertAuthorized?.();
 storage.transactionSync(()=>{if(!same(capture(storage),original)||canonicalRows(storage)!==rows)fail();storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${TABLE}(plan_digest TEXT NOT NULL,name TEXT NOT NULL,document TEXT NOT NULL,PRIMARY KEY(plan_digest,name))`);if(readClaim()!==undefined)fail();for(const[name,document]of [['claim',claimJson],...Object.entries(original)]){if(new TextEncoder().encode(document!).length>1_900_000)fail();storage.sql.exec(`INSERT INTO ${TABLE} VALUES(?,?,?)`,plan.planDigest,name!,document!);}});
 await storage.sync();
 const verify=async()=>{if(readClaim()!==claimJson||(await prepareSourceReadRecoveryPlan(storage,profile,context)).planDigest!==plan.planDigest)fail();};
 await verify();const capability=Object.freeze({});capabilities.set(capability,{storage,fingerprint:profile.fingerprint,verify,generation:plan.authGeneration,expected:{cycleId:plan.cycleId,revision:plan.sourceRevision}});
 let result:Awaited<ReturnType<ConfiguredCredentialOwner['recoverSourceListRead']>>;
 try{result=await owner.recoverSourceListRead(capability,options);}finally{capabilities.delete(capability);}
 const diag=result.diagnostic,success=!!result.source&&diag.requestsUsed===1&&diag.requestsCompleted===1&&diag.requestsActive===0&&!diag.unresolved&&diag.firstFailure===null;
 if(!success){storage.transactionSync(()=>{if(readClaim()!==claimJson)fail();storage.sql.exec(`INSERT INTO ${TABLE} VALUES(?,?,?)`,plan.planDigest,'result',JSON.stringify({version:1,phase:'failed',diagnostic:diag,horizonExpired:result.horizonExpired,originalOutcome:'unresolved'}));});await storage.sync();return{phase:'failed' as const,diagnostic:diag};}
 const after=capture(storage),nextSource=result.source!;
 if(nextSource.revision!==plan.sourceRevision+2||nextSource.cycleId!==plan.cycleId||nextSource.runId!==plan.runId||!same(JSON.parse(after.source!),nextSource)||!same({...after,source:original.source},original)||canonicalRows(storage)!==rows)fail();
 const audit={version:1,kind:'source-list-read-reconciled',planDigest:plan.planDigest,authorizationReference:input.authorizationReference,originalOutcome:'unresolved',sourceDigest:await hash(after.source!),diagnostic:diag,horizonExpired:result.horizonExpired};
 const auditDigest=await hash(stable({claim,original,audit}));
 const s=JSON.parse(original.runtime!),j=JSON.parse(original.journal!),g=JSON.parse(original.gate!),w=JSON.parse(original.wake!);
 const summary={generation:plan.runtimeRevision,triggerId:j.active.triggerId,planDigest:j.active.planDigest,receiptDigest:await hash(stable(audit)),resolution:{kind:'source-list-read-reconciled',auditDigest}};
 const terminal={...summary,rootDigest:await hash(stable({schema:'configured-source-list-read-reconciliation-v1',previousRoot:j.rootDigest,terminal:summary}))};
 const revision=plan.runtimeRevision+1,stage=nextSource.phase==='source_complete'?'course':'source',receiptId=`CF_source_reconciled_${auditDigest}`,now=options.now();if(!integer(now))fail();
 const writes={runtime:{...s,revision,stage,receiptId,source:nextSource},journal:{...j,generation:revision,rootDigest:terminal.rootDigest,latestTerminal:terminal,active:null},gate:{...g,generation:revision,phase:'ready',active:null,ready:{reference:{...g.ready.reference,cursorId:`CF_runtime_${revision}`,journalGeneration:revision,journalRootDigest:terminal.rootDigest},terminal,receiptId}},wake:{...w,revision,stage,phase:'ready',dueAt:now+5000}};
 options.assertAuthorized?.();
 storage.transactionSync(()=>{if(readClaim()!==claimJson||!same(capture(storage),after)||canonicalRows(storage)!==rows)fail();storage.sql.exec(`INSERT INTO ${TABLE} VALUES(?,?,?)`,plan.planDigest,'result',JSON.stringify({...audit,phase:'reconciled',auditDigest}));storage.sql.exec(`INSERT INTO ${TABLE} VALUES(?,?,?)`,plan.planDigest,'verified-source',after.source!);for(const[key,value]of Object.entries(writes)){const document=JSON.stringify(value);if(new TextEncoder().encode(document).length>1_900_000)fail();storage.sql.exec(`UPDATE ${names[key as keyof typeof names]} SET document=? WHERE slot=1`,document);}});
 await storage.sync();return{phase:'reconciled' as const,auditDigest,originalOutcome:'unresolved',runtimeRevision:revision,sourceRevision:nextSource.revision,diagnostic:diag,horizonExpired:result.horizonExpired};
}
