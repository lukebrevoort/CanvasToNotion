/** One-time local reconciliation of the exact initial identity GET. Call under
 * exclusive DO control, then discard the failed runtime instance. No network,
 * credential reads, alarm writes, canonical row changes or original success. */
import type {RuntimeProfile} from './runtime-profile.js';
import type {InitialIdentityProbeStorage} from './initial-identity-probe.js';
import {prepareInitialIdentityRecoveryPlan,type InitialIdentityRecoveryContext} from './initial-identity-recovery-plan.js';
import {createConfiguredCanvasPageState} from './canvas-pages.js';
import {sameHistoricalDisposition as same} from './historical-disposition.js';
const TABLE='initial_identity_reconciliation_v1';
const OLD='initial-identity-probe-v1',CORRECTED='initial-identity-user-agent-probe-v1';
const fail=():never=>{throw Error('Initial identity reconciliation refused; inspect original evidence');};
const hash=async(s:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
const tables=['configured_runtime_v1','configured_canonical_cycle_v1','configured_compact_journal_v3','configured_compact_coordinator_v3','configured_wake_v1','configured_credentials_v1','canonical_import_v1'] as const;
export async function reconcileInitialIdentity(storage:InitialIdentityProbeStorage,profile:RuntimeProfile,context:InitialIdentityRecoveryContext,input:{planDigest:string;correctiveProbeDigest:string;authorizationReference:string;now:number;assertAuthorized?:()=>void}){
 if(!/^[a-f0-9]{64}$/.test(input.planDigest)||! /^[a-f0-9]{64}$/.test(input.correctiveProbeDigest)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(input.authorizationReference)||!Number.isSafeInteger(input.now)||input.now<0||!Number.isSafeInteger(input.now+5000))fail();
 const read=(table:string)=>{const rows=storage.sql.exec<{document:string}>(`SELECT document FROM ${table} WHERE slot=1`).toArray();if(rows.length!==1)fail();return rows[0]!.document;};
 const capture=()=>Object.fromEntries(tables.map(t=>[t,read(t)]));
 const canonical=()=>JSON.stringify(['meta','sync_runs','courses','assignments','snapshots','pending_assignment_projections','sqlite_sequence'].map(t=>[t,storage.sql.exec(`SELECT * FROM ${t} ORDER BY 1`).toArray()]));
 const original=capture(),canonicalBefore=canonical();
 const plan=await prepareInitialIdentityRecoveryPlan(storage,profile,context);
 if(plan.planDigest!==input.planDigest)fail();
 const old=await storage.get<any>(OLD),corrected=await storage.get<any>(CORRECTED);
 const oldResult={identityMatches:false,httpStatus:403,diagnostic:{requestsUsed:1,requestsCompleted:1,requestsActive:0,unresolved:true,firstFailure:{code:'response',operationKind:'read',httpStatusClass:4}}};
 const result={identityMatches:true,httpStatus:200,diagnostic:{requestsUsed:1,requestsCompleted:1,requestsActive:0,unresolved:false,firstFailure:null}};
 if(!same(old,{version:1,phase:'recorded',plan,result:oldResult})||!same(corrected,{version:1,phase:'recorded',plan,requestPolicy:'canvas-user-agent-v1',predecessorDigest:await hash(JSON.stringify(old)),result})||await hash(JSON.stringify(corrected))!==input.correctiveProbeDigest)fail();
 const audit={version:1,kind:'initial-identity-read-reconciled',originalOutcome:'unresolved',authorizationReference:input.authorizationReference,reconciledAt:input.now,plan,original,originalProbe:old,correctiveProbe:corrected};
 const auditDigest=await hash(JSON.stringify(audit));
 const runtime=JSON.parse(original.configured_runtime_v1!),source=JSON.parse(original.configured_canonical_cycle_v1!),journal=JSON.parse(original.configured_compact_journal_v3!),gate=JSON.parse(original.configured_compact_coordinator_v3!),wake=JSON.parse(original.configured_wake_v1!);
 const receiptDigest=await hash(JSON.stringify({kind:'initial-identity-read-reconciled',originalOutcome:'unresolved',auditDigest,correctiveProbeDigest:input.correctiveProbeDigest}));
 const terminalSummary={generation:0,triggerId:journal.active.triggerId,planDigest:journal.active.planDigest,receiptDigest,resolution:{kind:'initial-identity-read-reconciled',auditDigest}};
 const terminal={...terminalSummary,rootDigest:await hash(JSON.stringify({schema:'configured-initial-identity-reconciliation-v1',profileFingerprint:profile.fingerprint,previousRoot:journal.rootDigest,terminal:terminalSummary}))};
 const receiptId=`CF_identity_reconciled_${auditDigest}`;
 const nextSource={...source,revision:3,status:'ready',phase:'courses',userId:profile.canvasUserId,page:createConfiguredCanvasPageState(profile,{endpoint:{kind:'courses',enrollmentState:'active'},maxPages:50,maxItems:5000})};
 const nextRuntime={...runtime,revision:1,receiptId,source:nextSource};
 const nextJournal={...journal,generation:1,rootDigest:terminal.rootDigest,latestTerminal:terminal,active:null};
 const nextGate={...gate,generation:1,phase:'ready',active:null,ready:{reference:{...gate.ready.reference,cursorId:'CF_runtime_1',journalGeneration:1,journalRootDigest:terminal.rootDigest},terminal,receiptId}};
 const nextWake={...wake,revision:1,phase:'ready',dueAt:input.now+5000};
 const writes=[['configured_runtime_v1',nextRuntime],['configured_canonical_cycle_v1',nextSource],['configured_compact_journal_v3',nextJournal],['configured_compact_coordinator_v3',nextGate],['configured_wake_v1',nextWake]] as const;
 // Split full evidence into bounded rows; preserve original JSON byte-for-byte.
 const auditRows=[['summary',JSON.stringify({...audit,original:undefined,originalProbe:undefined,correctiveProbe:undefined,auditDigest})],['originalProbe',JSON.stringify(old)],['correctiveProbe',JSON.stringify(corrected)],...Object.entries(original)] as [string,string][];
 if([...auditRows.map(r=>r[1]),...writes.map(r=>JSON.stringify(r[1]))].some(s=>new TextEncoder().encode(s).length>1_900_000))fail();
 if(!same(await storage.get(OLD),old)||!same(await storage.get(CORRECTED),corrected)||(await prepareInitialIdentityRecoveryPlan(storage,profile,context)).planDigest!==input.planDigest)fail();
 input.assertAuthorized?.();
 storage.transactionSync(()=>{
  if(!same(capture(),original)||canonical()!==canonicalBefore||storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?",TABLE).toArray().length)fail();
  storage.sql.exec(`CREATE TABLE ${TABLE}(name TEXT PRIMARY KEY,document TEXT NOT NULL)`);
  for(const [name,document]of auditRows)storage.sql.exec(`INSERT INTO ${TABLE}(name,document) VALUES(?,?)`,name,document);
  for(const [table,document]of writes)storage.sql.exec(`UPDATE ${table} SET document=? WHERE slot=1`,JSON.stringify(document));
 });
 await storage.sync();
 return Object.freeze({version:1,auditDigest,originalOutcome:'unresolved',resolution:'initial-identity-read-reconciled',runtimeRevision:1,sourceRevision:3,nextDueAt:nextWake.dueAt});
}
