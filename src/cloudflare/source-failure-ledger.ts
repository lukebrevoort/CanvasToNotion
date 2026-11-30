/** Additive diagnostics for future failures only; never grants replay authority. */
import type {DurableSqlStorage} from './sqlite-storage.js';
import type {CanonicalCycleState} from './canonical-cycle.js';
import type {RuntimeProfile} from './runtime-profile.js';
import type {BoundedJsonTransport} from './transport-core.js';
const codes=['invalid','busy','budget','uncertain','timeout','aborted','redirect','response','body_limit','transport'];
export const SOURCE_FAILURE_TABLE='configured_source_failures_v1';
export async function recordSourceFailure(storage:DurableSqlStorage,profile:RuntimeProfile,state:CanonicalCycleState,input:ReturnType<BoundedJsonTransport['diagnostic']>,category:'provider-request'|'response-validation'):Promise<void>{
 const fail=():never=>{throw Error('Source diagnostic refused');};
 const phases=['me','courses','groups','assignments','submission'];
 if(!phases.includes(state.phase)||!Number.isSafeInteger(state.runId)||!Number.isSafeInteger(state.revision)||state.runId<1||state.revision<1||!['provider-request','response-validation'].includes(category))fail();
 const counter=(n:unknown)=>{if(!Number.isSafeInteger(n)||(n as number)<0||(n as number)>50)fail();return n as number;};
 const first=input.firstFailure;
 if(typeof input.unresolved!=='boolean'||first&&(!codes.includes(first.code)||!['read','write',null].includes(first.operationKind)||![null,1,2,3,4,5].includes(first.httpStatusClass)))fail();
 const exact=first?.httpStatus??null;
 if(exact!==null&&(!Number.isInteger(exact)||exact<100||exact>599||Math.floor(exact/100)!==first?.httpStatusClass))fail();
 const diagnostic={requestsUsed:counter(input.requestsUsed),requestsCompleted:counter(input.requestsCompleted),requestsActive:counter(input.requestsActive),unresolved:input.unresolved,
  firstFailure:first?{code:first.code,operationKind:first.operationKind,httpStatusClass:first.httpStatusClass,httpStatus:exact}:null};
 const document=JSON.stringify({version:1,profileFingerprint:profile.fingerprint,runId:state.runId,sourceRevision:state.revision,phase:state.phase,category,diagnostic});
 storage.transactionSync(()=>{
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${SOURCE_FAILURE_TABLE}(run_id INTEGER NOT NULL,source_revision INTEGER NOT NULL,document TEXT NOT NULL,PRIMARY KEY(run_id,source_revision))`);
  storage.sql.exec(`INSERT INTO ${SOURCE_FAILURE_TABLE}(run_id,source_revision,document) VALUES(?,?,?)`,state.runId,state.revision,document);
 });
 await storage.sync();
}

/** The journal stays fenced for explicit recovery; readers can distinguish a
 * recorded failed read from a live in-flight request without treating it as ok. */
export function readBlockedSourceFailure(storage:DurableSqlStorage,profile:RuntimeProfile,state:CanonicalCycleState){
 if(state.status!=='reading'||!['me','courses','groups','assignments','submission'].includes(state.phase)||![state.runId,state.revision].every(n=>Number.isSafeInteger(n)&&n>0))return null;
 if(!storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",SOURCE_FAILURE_TABLE).toArray().length)return null;
 const row=storage.sql.exec<{document:string}>(`SELECT document FROM ${SOURCE_FAILURE_TABLE} WHERE run_id=? AND source_revision=?`,state.runId,state.revision).toArray()[0];
 if(!row||typeof row.document!=='string'||row.document.length>4096)return null;
 let value:any;try{value=JSON.parse(row.document);}catch{return null;}
 if(value?.version!==1||value.profileFingerprint!==profile.fingerprint||value.runId!==state.runId||value.sourceRevision!==state.revision||value.phase!==state.phase||
    !['provider-request','response-validation'].includes(value.category)||value.diagnostic?.unresolved!==true)return null;
 const first=value.diagnostic.firstFailure;
 if(first!==null&&(!first||!codes.includes(first.code)||!['read','write',null].includes(first.operationKind)||![null,1,2,3,4,5].includes(first.httpStatusClass)))return null;
 const status=first?.httpStatus??null;
 if(status!==null&&(!Number.isInteger(status)||status<100||status>599||Math.floor(status/100)!==first.httpStatusClass))return null;
 return { disposition:'blocked-requires-reconciliation' as const, category:value.category as 'provider-request'|'response-validation', httpStatus:status as number|null };
}
