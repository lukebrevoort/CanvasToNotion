/** Explicit cutover disposition, never a claim that an old executor terminated.
 * No sync_runs row is written. Only exact imported history can be excluded from
 * NEW configured-writer admission. This is not a retry/takeover or remote fence. */
import type {StoreSqlPort} from '../store/core.js';
import {assertRuntimeProfile,type RuntimeProfile} from './runtime-profile.js';
import {createDurableSqlDatabase} from './canonical-sql.js';
import type {DurableSqlStorage} from './sqlite-storage.js';
const TABLE='configured_historical_disposition_v1';
const RUN_KEYS=['id','started_at','finished_at','status','courses_seen','assignments_seen','changes_pushed','error'] as const;
export interface HistoricalRun {
 id:number;started_at:string;finished_at:null;status:'running';courses_seen:number|null;assignments_seen:number|null;changes_pushed:number|null;error:string|null;
}
export interface HistoricalDisposition {
 version:1;profileFingerprint:string;snapshotDigest:string;cutoverReference:string;
 decision:'exclude-exact-imported-history-from-new-writer';decidedAt:string;
 authorizationReference:string;notionCredentialRevocationReference:string;
 oldExecutorTermination:'unproven';oldRemoteEffects:'unresolved';residualCanvasAccess:'accepted-unproven';
 originalRuns:HistoricalRun[];
}
const PLAN_KEYS=['version','profileFingerprint','snapshotDigest','cutoverReference','decision','decidedAt','authorizationReference','notionCredentialRevocationReference','oldExecutorTermination','oldRemoteEffects','residualCanvasAccess','originalRuns'];
const fail=():never=>{throw Error('Historical disposition refused; original uncertainty retained');};
const ref=(x:unknown)=>typeof x==='string'&&/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(x);
const hex=(x:unknown)=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const date=(x:unknown)=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
function keys(x:unknown,wanted:readonly string[]):boolean{
 if(!x||typeof x!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(x)))return false;
 const d=Object.getOwnPropertyDescriptors(x);return Reflect.ownKeys(x).length===wanted.length&&wanted.every(k=>Object.hasOwn(d,k)&&Object.hasOwn(d[k]!,'value')&&d[k]!.enumerable);
}
const stable=(x:any):string=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?`[${x.map(stable).join(',')}]`:`{${Object.keys(x).sort().map(k=>`${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}`;
export const sameHistoricalDisposition=(a:unknown,b:unknown):boolean=>stable(a)===stable(b);
/** Shape/binding verification does not establish the truth of evidence refs.
 * Operator must independently verify authorization, old Notion credential
 * revocation and the accepted residual old Canvas/late-effects risk. */
export function validateHistoricalDisposition(input:unknown,context:{profileFingerprint:string;snapshotDigest:string;cutoverReference:string}):HistoricalDisposition{
 if(!keys(input,PLAN_KEYS))fail();const p=input as HistoricalDisposition;
 if(p.version!==1||!hex(p.profileFingerprint)||p.profileFingerprint!==context.profileFingerprint||!hex(p.snapshotDigest)||p.snapshotDigest!==context.snapshotDigest||
 !ref(p.cutoverReference)||p.cutoverReference!==context.cutoverReference||p.decision!=='exclude-exact-imported-history-from-new-writer'||!date(p.decidedAt)||
 !ref(p.authorizationReference)||!ref(p.notionCredentialRevocationReference)||p.oldExecutorTermination!=='unproven'||p.oldRemoteEffects!=='unresolved'||p.residualCanvasAccess!=='accepted-unproven'||
 !Array.isArray(p.originalRuns)||p.originalRuns.length<1||p.originalRuns.length>16)fail();
 let prior=0;for(const r of p.originalRuns){
  if(!keys(r,RUN_KEYS)||!Number.isSafeInteger(r.id)||r.id<=prior||!date(r.started_at)||r.finished_at!==null||r.status!=='running'||Date.parse(r.started_at)>Date.parse(p.decidedAt)||
   ![r.courses_seen,r.assignments_seen,r.changes_pushed].every(x=>x===null||Number.isSafeInteger(x)&&x>=0)||!(r.error===null||typeof r.error==='string'&&r.error.length<=16384))fail();prior=r.id;
 }
 if(new TextEncoder().encode(JSON.stringify(p)).length>65536)fail();
 return structuredClone(p);
}
function assertImportedRows(runs:any[],plan:HistoricalDisposition|undefined):void{
 const running=runs.filter(r=>r.status==='running');
 if(!plan){if(running.length)fail();return;}
 const latest=runs.at(-1);
 // A latest/current unfinished run cannot be reclassified. A strictly newer
 // successful import row is required; its actual successful watermark is kept.
 // The legacy engine stores an empty errors.join(...) string on success.
 if(!latest||latest.status!=='ok'||latest.error!==null&&latest.error!==''||!date(latest.finished_at)||!date(latest.started_at)||Date.parse(latest.finished_at)<Date.parse(latest.started_at)||
 Date.parse(latest.finished_at)>Date.parse(plan.decidedAt)||plan.originalRuns.some(r=>r.id>=latest.id||Date.parse(r.started_at)>Date.parse(latest.started_at))||!sameHistoricalDisposition(running,plan.originalRuns))fail();
}
/** Pure preclaim validation. Never changes/repairs the canonical transfer. */
export function validateDispositionSnapshot(document:string,context:{profileFingerprint:string;snapshotDigest:string;cutoverReference:string},input?:unknown):HistoricalDisposition|undefined{
 const plan=input===undefined?undefined:validateHistoricalDisposition(input,context);
 const snapshot=JSON.parse(document);if(snapshot.profileFingerprint!==context.profileFingerprint||!Array.isArray(snapshot.tables))fail();
 const table=snapshot.tables.filter((t:any)=>t.name==='sync_runs');if(table.length!==1||!Array.isArray(table[0].rows))fail();
 const runs=table[0].rows.map((row:unknown)=>{if(!Array.isArray(row)||row.length!==RUN_KEYS.length)fail();return Object.fromEntries(RUN_KEYS.map((key,i)=>[key,(row as unknown[])[i]]));});
 if(runs.some((r:any,i:number)=>!Number.isSafeInteger(r.id)||r.id<=0||i>0&&r.id<=runs[i-1].id))fail();
 assertImportedRows(runs,plan);return plan;
}
function importedContext(db:StoreSqlPort,profile:RuntimeProfile,plan:HistoricalDisposition){
 const row=db.prepare('SELECT document FROM canonical_import_v1 WHERE slot=1').get() as {document:string}|undefined;if(!row)fail();const imported=JSON.parse(row!.document);
 if(imported.digest!==plan.snapshotDigest||imported.profileFingerprint!==profile.fingerprint||imported.status!=='imported-unverified')fail();
}
/** One-time, explicitly requested receipt creation before bootstrap. Failure
 * after commit/sync is uncertain; table existence prevents reuse even if empty. */
export async function installHistoricalDisposition(storage:DurableSqlStorage,profile:RuntimeProfile,input:HistoricalDisposition,context:{snapshotDigest:string;cutoverReference:string}):Promise<void>{
 assertRuntimeProfile(profile);const plan=validateHistoricalDisposition(input,{...context,profileFingerprint:profile.fingerprint}),db=createDurableSqlDatabase(storage);
 storage.transactionSync(()=>{
  if(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(TABLE)||db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='configured_runtime_v1'").get()||db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='configured_canonical_cycle_v1'").get())fail();
  importedContext(db,profile,plan);assertImportedRows(db.prepare('SELECT * FROM sync_runs ORDER BY id').all(),plan);
  db.exec(`CREATE TABLE ${TABLE}(slot INTEGER PRIMARY KEY CHECK(slot=1),document TEXT NOT NULL)`);
  db.prepare(`INSERT INTO ${TABLE} VALUES(1,?)`).run(JSON.stringify(plan));
 });await storage.sync();
}
/** Synchronous fail-closed gate, checked during initial admission and every
 * configured runtime step/next cycle. Current active run ID is never excused by
 * historical disposition and must independently match the runtime's source. */
export function assertNoUnclassifiedRunning(db:StoreSqlPort,profile:RuntimeProfile,expected?:HistoricalDisposition,activeRunId?:number):void{
 assertRuntimeProfile(profile);
 const exists=Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(TABLE));
 let plan:HistoricalDisposition|undefined;
 if(expected!==undefined){
  plan=validateHistoricalDisposition(expected,{profileFingerprint:profile.fingerprint,snapshotDigest:expected.snapshotDigest,cutoverReference:expected.cutoverReference});
  if(!exists)fail();const stored=db.prepare(`SELECT slot,document FROM ${TABLE}`).all() as {slot:number;document:string}[];
  if(stored.length!==1||stored[0]!.slot!==1||!sameHistoricalDisposition(JSON.parse(stored[0]!.document),plan))fail();
  importedContext(db,profile,plan);
  for(const original of plan.originalRuns)if(original.id===activeRunId||!sameHistoricalDisposition(db.prepare('SELECT * FROM sync_runs WHERE id=?').get(original.id),original))fail();
 }else if(exists)fail();
 const excluded=new Set(plan?.originalRuns.map(r=>r.id)??[]);
 for(const row of db.prepare("SELECT id FROM sync_runs WHERE status='running'").all() as {id:number}[])if(row.id!==activeRunId&&!excluded.has(row.id))fail();
}
