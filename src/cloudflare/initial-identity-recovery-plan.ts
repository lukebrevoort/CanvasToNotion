/** Read-only preparation for a separately authorized initial identity GET probe.
 * This module cannot fetch, decrypt, claim, reset, acknowledge, or arm anything.
 * A plan pins existing evidence; it does NOT prove in-flight work has settled or
 * authorize retryRead, refresh, a journal reset, or a new ordinary sync run. */
import {assertRuntimeProfile,type RuntimeProfile} from './runtime-profile.js';
import type {DurableSqlStorage} from './sqlite-storage.js';
import {createDurableSqlDatabase} from './canonical-sql.js';
import {exportCanonicalState} from './canonical-transfer.js';
import {assertNoUnclassifiedRunning,sameHistoricalDisposition,type HistoricalDisposition} from './historical-disposition.js';
import {configuredJournalBinding,configuredPlanDigest,configuredTriggerId,type CompactOperation} from './compact-journal.js';

type Storage=DurableSqlStorage&{get<T>(key:string):Promise<T|undefined>;getAlarm():Promise<number|null>};
export interface InitialIdentityRecoveryContext {
 objectId:string;snapshotDigest:string;cutoverReference:string;keyVersion:string;historicalDisposition?:HistoricalDisposition;
}
export interface InitialIdentityRecoveryPlan {
 version:1;authority:'read-only-plan';originalOutcome:'unresolved';objectId:string;profileFingerprint:string;snapshotDigest:string;initializedDigest:string;
 runId:number;sourceRevision:1;runtimeRevision:0;authGeneration:0;keyVersion:string;
 request:Readonly<{method:'GET';url:string}>;
 evidenceDigests:Readonly<Record<'runtime'|'source'|'journal'|'coordinator'|'wake'|'credentials'|'imported'|'provisioningClaim'|'activationClaim'|'canonical',string>>;
 planDigest:string;
}
const fail=():never=>{throw Error('Initial identity recovery plan refused; evidence unchanged');};
const hex=(x:unknown,n=64):x is string=>typeof x==='string'&&new RegExp(`^[a-f0-9]{${n}}$`).test(x);
const same=sameHistoricalDisposition;
const stable=(x:any):string=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?`[${x.map(stable).join(',')}]`:`{${Object.keys(x).sort().map(k=>`${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}`;
const digest=async(value:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),x=>x.toString(16).padStart(2,'0')).join('');
const tables={runtime:'configured_runtime_v1',source:'configured_canonical_cycle_v1',journal:'configured_compact_journal_v3',coordinator:'configured_compact_coordinator_v3',wake:'configured_wake_v1',credentials:'configured_credentials_v1',imported:'canonical_import_v1'} as const;

export async function prepareInitialIdentityRecoveryPlan(storage:Storage,profile:RuntimeProfile,context:InitialIdentityRecoveryContext):Promise<Readonly<InitialIdentityRecoveryPlan>>{
 assertRuntimeProfile(profile);
 if(!hex(context.objectId)||!hex(context.snapshotDigest)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(context.cutoverReference)||!/^[-A-Za-z0-9_]{1,80}$/.test(context.keyVersion))fail();
 const ro:DurableSqlStorage={sql:{exec:<T extends Record<string,string|number|null|ArrayBuffer>>(sql:string,...values:(string|number|null)[])=>{
  if(sql.includes(';')||!/^\s*(?:SELECT\b|PRAGMA\s+table_info\([a-z_]+\)\s*$)/i.test(sql))fail();return storage.sql.exec<T>(sql,...values);
 }},transactionSync:fn=>fn(),sync:async()=>fail()};
 const db=createDurableSqlDatabase(ro);
 const capture=()=>Object.fromEntries(Object.entries(tables).map(([name,table])=>{
  const rows=db.prepare(`SELECT slot,document FROM ${table}`).all() as {slot:number;document:string}[];
  if(rows.length!==1||rows[0]!.slot!==1||typeof rows[0]!.document!=='string'||new TextEncoder().encode(rows[0]!.document).length>1_900_000)fail();
  return [name,rows[0]!.document];
 })) as Record<keyof typeof tables,string>;
 const raw=capture();
 const s=JSON.parse(raw.runtime),source=JSON.parse(raw.source),j=JSON.parse(raw.journal),g=JSON.parse(raw.coordinator),w=JSON.parse(raw.wake),auth=JSON.parse(raw.credentials),imported=JSON.parse(raw.imported);
 const provision=await storage.get<any>('private-provisioning-claim-v1'),activation=await storage.get<any>('private-activation-claim-v1');
 if(await storage.getAlarm()!==null)fail();
 if(!provision||Object.keys(provision).sort().join(',')!=='digest,initializedDigest,nonce,phase'||provision.phase!=='complete'||provision.digest!==context.snapshotDigest||!hex(provision.initializedDigest)||!hex(provision.nonce)||
 !activation||Object.keys(activation).sort().join(',')!=='digest,nonce,phase'||activation.phase!=='claimed'||activation.digest!==context.snapshotDigest||!hex(activation.nonce))fail();
 if(s.version!==1||s.profileFingerprint!==profile.fingerprint||s.revision!==0||s.cycle!==0||s.stage!=='source'||s.receiptId!=='CF_runtime_initial'||s.cutoverReference!==context.cutoverReference||
 !same(s.historicalDisposition,context.historicalDisposition)||!same(s.courses,[])||!same(s.entries,[])||s.coverageCaptured!==false||s.archive!==null)fail();
 const initial=s.source;
 if(!initial||initial.schemaVersion!==1||initial.syntheticOnly!==false||initial.profileFingerprint!==profile.fingerprint||initial.cycleId!=='CF_cycle_0'||initial.revision!==0||initial.status!=='ready'||initial.phase!=='me'||
 !Number.isSafeInteger(initial.runId)||initial.runId<1||typeof initial.startedAt!=='string'||!Number.isFinite(Date.parse(initial.startedAt))||initial.full!==false||initial.userId!==null||
 !same(initial.courses,[])||initial.courseIndex!==0||!same(initial.groups,[])||initial.page!==null||initial.staged!==null||initial.coursesSeen!==0||initial.assignmentsSeen!==0||initial.fallbackUnavailable!==0||initial.finalization!==undefined)fail();
 if(!same(source,{...initial,status:'reading',revision:1}))fail();
 if(imported.schemaVersion!==1||imported.status!=='imported-unverified'||imported.profileFingerprint!==profile.fingerprint||imported.digest!==context.snapshotDigest)fail();
 assertNoUnclassifiedRunning(db,profile,context.historicalDisposition,initial.runId);
 const latest=db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get() as any;
 if(!latest||latest.id!==initial.runId||latest.started_at!==initial.startedAt||latest.finished_at!==null||latest.status!=='running'||latest.error!==null||
 ![latest.courses_seen,latest.assignments_seen,latest.changes_pushed].every(n=>n===null||n===0))fail();
 const binding=configuredJournalBinding(profile),triggerId=configuredTriggerId(profile,0),zero='0'.repeat(64);
 const operation:CompactOperation={kind:'write',targetId:'CF_source',requestDigest:await digest(stable({profile:profile.fingerprint,state:s}))};
 const planDigest=await configuredPlanDigest(profile,0,[operation]);
 const ready={reference:{artifactId:'CF_canonical_import',artifactDigest:context.snapshotDigest,cursorId:'CF_runtime_0',journalGeneration:0,journalRootDigest:zero},terminal:null,receiptId:'CF_runtime_initial'};
 const expectedJournal={schemaVersion:3,runtimeFingerprint:profile.fingerprint,binding,generation:0,rootDigest:zero,latestTerminal:null,active:{generation:0,triggerId,planDigest,phase:'uncertain',plan:[operation],outcomes:[{status:'uncertain'}]}};
 if(!same(j,expectedJournal))fail();
 const expectedGate={schemaVersion:3,runtimeFingerprint:profile.fingerprint,binding,generation:0,phase:'uncertain',ready,active:{kind:'run',triggerId,expected:ready.reference,importReference:null,nextCursorId:'CF_runtime_1',planDigest,plan:[operation]}};
 if(!same(g,expectedGate))fail();
 if(!same(w,{mode:'configured',profileFingerprint:profile.fingerprint,revision:0,cycle:0,stage:'source',dueAt:w.dueAt,phase:'running'})||!Number.isSafeInteger(w.dueAt)||w.dueAt<0)fail();
 if(Object.keys(auth).sort().join(',')!=='ciphertext,generation,iv,keyVersion,phase,profileFingerprint,schemaVersion'||auth.schemaVersion!==1||auth.profileFingerprint!==profile.fingerprint||auth.keyVersion!==context.keyVersion||auth.generation!==0||auth.phase!=='ready'||typeof auth.iv!=='string'||typeof auth.ciphertext!=='string')fail();
 const canonical=await exportCanonicalState(db,profile);
 if(canonical.digest!==provision.initializedDigest)fail();
 const evidenceDigests=Object.fromEntries(await Promise.all(Object.entries(raw).map(async([name,value])=>[name,await digest(value)]))) as InitialIdentityRecoveryPlan['evidenceDigests'];
 const hashes={...evidenceDigests,provisioningClaim:await digest(JSON.stringify(provision)),activationClaim:await digest(JSON.stringify(activation)),canonical:canonical.digest};
 // Do not let an async crypto/storage yield turn an old observation into a plan
 // for a newly advanced state. Canonical hash also covers original row contents.
 const plan={version:1 as const,authority:'read-only-plan' as const,originalOutcome:'unresolved' as const,objectId:context.objectId,profileFingerprint:profile.fingerprint,snapshotDigest:context.snapshotDigest,initializedDigest:provision.initializedDigest,
 runId:initial.runId,sourceRevision:1 as const,runtimeRevision:0 as const,authGeneration:0 as const,keyVersion:context.keyVersion,request:{method:'GET' as const,url:profile.canvasOrigin+'/api/v1/users/self'},evidenceDigests:hashes};
 const result={...plan,planDigest:await digest(JSON.stringify(plan))};if(!same(await storage.get('private-provisioning-claim-v1'),provision)||!same(await storage.get('private-activation-claim-v1'),activation)||await storage.getAlarm()!==null||(await exportCanonicalState(db,profile)).digest!==canonical.digest||!same(capture(),raw))fail();
 Object.freeze(result.request);Object.freeze(result.evidenceDigests);return Object.freeze(result);
}
