import {validateHistoricalDisposition,validateDispositionSnapshot,sameHistoricalDisposition,type HistoricalDisposition} from './historical-disposition.js';
/** Temporary, private cutover authority. Remove its Worker entrypoint after use.
 * Trusted deployment bindings pin every target; requests cannot choose a profile.
 * A claim is persisted before schema creation. Any interrupted attempt requires
 * explicit inspection/reconciliation, never retry, overwrite or reset. */
import {createStore} from '../store/core.js';
import {createDurableSqlDatabase} from './canonical-sql.js';
import {CanonicalStateImporter,canonicalTransferDigest,exportCanonicalState,canonicalTransferVersion} from './canonical-transfer.js';
import {ConfiguredCredentialOwner} from './configured-auth.js';
import {ConfiguredSyncRuntime} from './configured-runtime.js';
import {createRuntimeProfile,type DeploymentConfiguration} from './runtime-profile.js';
import type {DurableSqlStorage} from './sqlite-storage.js';
export interface ProvisionBindings {
 SYNC_ENABLED?:string; SYNC_PROFILE?:string; SYNC_ENVELOPE_KEY?:string; SYNC_KEY_VERSION?:string;
 PROVISION_MANIFEST?:string; PROVISION_CAPABILITY?:string; SYNC_ACCOUNT_ID?:string; PROVISION_OBJECT_NAME?:string;
}
export interface ProvisionManifest {
 version:1|2;accountId:string;objectName:string;objectId:string;profileFingerprint:string;
 snapshotDigest:string;nonce:string;issuedAt:number;expiresAt:number;cutoverReference:string;historicalDisposition?:HistoricalDisposition;
}
export interface ProvisionStorage extends DurableSqlStorage {
 get<T>(key:string):Promise<T|undefined>;put(key:string,value:unknown):Promise<void>;
 getAlarm?():Promise<number|null>;
}
export interface ProvisionStatus {
 status:'provisioned-disabled-verified';objectId:string;profileFingerprint:string;digest:string;
 counts:Record<'meta'|'sync_runs'|'courses'|'assignments'|'snapshots'|'pending_assignment_projections',number>;
 keyVersion:string;runtime:{revision:0;cycle:0;stage:'source';phase:'ready'};alarm:null;
}
const CLAIM='private-provisioning-claim-v1';
function refuse():never{throw Error('Private provisioning refused; inspect cutover evidence');}
const hex=(x:unknown,n:number)=>typeof x==='string'&&new RegExp(`^[a-f0-9]{${n}}$`).test(x);
export function provisionManifest(env:ProvisionBindings,now:number):ProvisionManifest{
 if(env.SYNC_ENABLED!=='false'||!env.PROVISION_MANIFEST||!env.SYNC_ACCOUNT_ID||!env.PROVISION_CAPABILITY||!hex(env.PROVISION_CAPABILITY,64))refuse();
 let m:ProvisionManifest;try{m=JSON.parse(env.PROVISION_MANIFEST);}catch{return refuse();}
 if(!m||Object.keys(m).sort().join(',')!==['version','accountId','objectName','objectId','profileFingerprint','snapshotDigest','nonce','issuedAt','expiresAt','cutoverReference',...(m.version===2?['historicalDisposition']:[])].sort().join(',')||
 ![1,2].includes(m.version)||!hex(m.accountId,32)||m.accountId!==env.SYNC_ACCOUNT_ID||!hex(m.objectId,64)||!hex(m.profileFingerprint,64)||!hex(m.snapshotDigest,64)||!hex(m.nonce,64)||
 !/^[-A-Za-z0-9_]{1,80}$/.test(m.objectName)||m.objectName!==env.PROVISION_OBJECT_NAME||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(m.cutoverReference)||
 !Number.isSafeInteger(now)||!Number.isSafeInteger(m.issuedAt)||!Number.isSafeInteger(m.expiresAt)||m.issuedAt>now||now>=m.expiresAt||m.expiresAt-m.issuedAt>3600000||m.expiresAt<=m.issuedAt)refuse();
 if(m.version===2){validateHistoricalDisposition(m.historicalDisposition,m);if(Date.parse(m.historicalDisposition!.decidedAt)>m.issuedAt)refuse();}
 return m;
}
export async function readProvisionBody(request:Request):Promise<string>{
 if(!request.body)refuse();const reader=request.body.getReader();let total=0;const chunks:Uint8Array[]=[];
 try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>9*1024*1024)refuse();chunks.push(value);}}finally{await reader.cancel();}
 const bytes=new Uint8Array(total);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
 return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}
export class PrivateProvisioner {
 private tail:Promise<void>=Promise.resolve();
 constructor(private storage:ProvisionStorage,private env:ProvisionBindings,private objectId:string,private now=()=>Date.now()){}
 run(request:Request):Promise<Response>{
  const pending=this.tail.then(()=>this.perform(request));this.tail=pending.then(()=>undefined,()=>undefined);return pending;
 }
 private async perform(request:Request):Promise<Response>{try{
  const m=provisionManifest(this.env,this.now());
  if(request.method==='GET'&&new URL(request.url).pathname==='/status')return await this.status(request,m);
  if(request.method!=='POST'||new URL(request.url).pathname!=='/provision'||request.headers.get('Authorization')!==`Bearer ${this.env.PROVISION_CAPABILITY}`||request.headers.has('Origin')||request.headers.get('Content-Type')!=='application/json'||this.objectId!==m.objectId)refuse();
  const body=JSON.parse(await readProvisionBody(request));
  if(!body||Object.keys(body).sort().join(',')!=='credentials,document,nonce'||body.nonce!==m.nonce||typeof body.document!=='string')refuse();
  if(!this.env.SYNC_PROFILE||!this.env.SYNC_ENVELOPE_KEY||!this.env.SYNC_KEY_VERSION||!/^[A-Za-z0-9+/]{43}=$/.test(this.env.SYNC_ENVELOPE_KEY))refuse();
  const profile=await createRuntimeProfile(JSON.parse(this.env.SYNC_PROFILE) as DeploymentConfiguration);
  if(profile.fingerprint!==m.profileFingerprint||await canonicalTransferDigest(body.document)!==m.snapshotDigest)refuse();
  const transferVersion=canonicalTransferVersion(body.document,profile);
  validateDispositionSnapshot(body.document,m,m.historicalDisposition);
  const bytes=Uint8Array.from(atob(this.env.SYNC_ENVELOPE_KEY),c=>c.charCodeAt(0));
  const key=await crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);bytes.fill(0);
  if(await this.storage.get(CLAIM)!==undefined)refuse();
  // Refuse even an empty pre-existing application table; never repair/recreate it.
  if(this.storage.sql.exec<{name:string}>("SELECT name FROM sqlite_master WHERE type='table'").toArray().some(x=>!x.name.startsWith('_cf_')))refuse();
  provisionManifest(this.env,this.now());
  await this.storage.put(CLAIM,{nonce:m.nonce,digest:m.snapshotDigest,phase:'claimed'});await this.storage.sync();
  const deps={now:()=>new Date(this.now()).toISOString(),randomUUID:()=>crypto.randomUUID()};
  createStore(createDurableSqlDatabase(this.storage),deps,transferVersion===2?{prunedAt:true}:undefined);
  const imported=await new CanonicalStateImporter(this.storage,profile).import(body.document,m.snapshotDigest);
  const auth=new ConfiguredCredentialOwner(this.storage,profile,key,this.env.SYNC_KEY_VERSION);await auth.initialize(body.credentials);
  const runtime=new ConfiguredSyncRuntime(this.storage,profile,deps,auth,{fetch:()=>Promise.reject(Error('Provider access forbidden during provisioning')),requestBudget:50,operationTimeoutMs:20000},this.now);
  await runtime.initialize(m.snapshotDigest,m.cutoverReference,m.historicalDisposition);
  const status=await runtime.inspect();if(!sameHistoricalDisposition(status.state.historicalDisposition,m.historicalDisposition))refuse();if(status.gate.phase!=='ready'||status.wake?.phase!=='ready'||(await auth.inspect()).phase!=='ready')refuse();
  const initialized=await exportCanonicalState(createDurableSqlDatabase(this.storage),profile);
  await this.storage.put(CLAIM,{nonce:m.nonce,digest:m.snapshotDigest,phase:'complete',initializedDigest:initialized.digest});await this.storage.sync();
  return Response.json({status:'provisioned-disabled',profileFingerprint:profile.fingerprint,digest:m.snapshotDigest,counts:imported.counts,objectId:this.objectId});
 }catch{return Response.json({error:'Private provisioning refused; inspect cutover evidence'},{status:409});}}
 /** Persisted evidence only: no schema initialization, credential decryption,
  * refresh, provider request, durability write, alarm change or repair. */
 private async status(request:Request,m:ProvisionManifest):Promise<Response>{
  if(request.headers.get('Authorization')!==`Bearer ${this.env.PROVISION_CAPABILITY}`||request.headers.has('Origin')||request.body!==null||this.objectId!==m.objectId||!this.env.SYNC_PROFILE||!this.env.SYNC_KEY_VERSION||!this.env.SYNC_ENVELOPE_KEY||!/^[A-Za-z0-9+/]{43}=$/.test(this.env.SYNC_ENVELOPE_KEY)||typeof this.storage.getAlarm!=='function')refuse();
  const profile=await createRuntimeProfile(JSON.parse(this.env.SYNC_PROFILE));if(profile.fingerprint!==m.profileFingerprint)refuse();
  const claim=await this.storage.get<{nonce:string;digest:string;phase:string;initializedDigest:string}>(CLAIM);
  if(!claim||Object.keys(claim).sort().join(',')!=='digest,initializedDigest,nonce,phase'||claim.phase!=='complete'||claim.nonce!==m.nonce||claim.digest!==m.snapshotDigest||!hex(claim.initializedDigest,64)||await this.storage.get('private-activation-claim-v1')!==undefined||await this.storage.getAlarm()!==null)refuse();
  // Existing validators receive a capability that permits only reads. A future
  // accidental initialization, sync(), mutation or PRAGMA assignment fails shut.
  const readonly:DurableSqlStorage={
   sql:{exec:<T extends Record<string,string|number|null|ArrayBuffer>>(q:string,...v:(string|number|null)[])=>{
    if(q.includes(';')||!(/^SELECT\b/i.test(q.trim())||/^PRAGMA table_info\([A-Za-z_][A-Za-z0-9_]*\)$/i.test(q.trim())))refuse();
    return this.storage.sql.exec<T>(q,...v);
   }},transactionSync:fn=>fn(),sync:async()=>refuse(),
  };
  const importedRows=readonly.sql.exec<{document:string}>('SELECT document FROM canonical_import_v1 WHERE slot=1').toArray();if(importedRows.length!==1)refuse();
  const imported=JSON.parse(importedRows[0]!.document),tables=['meta','sync_runs','courses','assignments','snapshots','pending_assignment_projections'] as const;
  if(!imported||Object.keys(imported).sort().join(',')!=='counts,digest,profileFingerprint,schemaVersion,status'||imported.schemaVersion!==1||imported.status!=='imported-unverified'||imported.digest!==m.snapshotDigest||imported.profileFingerprint!==profile.fingerprint||!imported.counts||Object.keys(imported.counts).sort().join(',')!==[...tables].sort().join(','))refuse();
  const counts={} as ProvisionStatus['counts'];
  for(const table of tables){const count=imported.counts[table];if(!Number.isSafeInteger(count)||count<0||count>20000)refuse();
   const actual=readonly.sql.exec<{n:number}>(`SELECT COUNT(*) AS n FROM ${table}`).toArray();if(actual.length!==1||actual[0]!.n!==count+(table==='sync_runs'?1:0))refuse();counts[table]=count;
  }
  // Initialization adds one run and advances its sequence. The completed claim
  // pins that exact post-bootstrap canonical snapshot, including all row content
  // and both sequence high-water marks, so equal-count edits cannot pass status.
  if((await exportCanonicalState(createDurableSqlDatabase(readonly),profile)).digest!==claim.initializedDigest)refuse();
  const keyBytes=Uint8Array.from(atob(this.env.SYNC_ENVELOPE_KEY),c=>c.charCodeAt(0));
  const key=await crypto.subtle.importKey('raw',keyBytes,'AES-GCM',false,['encrypt','decrypt']);keyBytes.fill(0);
  const auth=new ConfiguredCredentialOwner(readonly,profile,key,this.env.SYNC_KEY_VERSION);
  const metadata=await auth.inspect();if(metadata.phase!=='ready'||metadata.generation!==0||metadata.profileFingerprint!==profile.fingerprint||metadata.keyVersion!==this.env.SYNC_KEY_VERSION)refuse();
  const runtime=new ConfiguredSyncRuntime(readonly,profile,{now:()=>new Date(this.now()).toISOString(),randomUUID:()=>refuse()},auth,{fetch:()=>Promise.reject(Error('Provider access forbidden during status')),requestBudget:50,operationTimeoutMs:20000},this.now);
  const initial=await runtime.inspectInitial(m.snapshotDigest,m.cutoverReference,m.historicalDisposition);
  provisionManifest(this.env,this.now());
  if(JSON.stringify(await this.storage.get(CLAIM))!==JSON.stringify(claim)||await this.storage.get('private-activation-claim-v1')!==undefined||await this.storage.getAlarm()!==null)refuse();
  const result:ProvisionStatus={status:'provisioned-disabled-verified',objectId:this.objectId,profileFingerprint:profile.fingerprint,digest:m.snapshotDigest,counts,keyVersion:metadata.keyVersion,runtime:initial,alarm:null};
  return Response.json(result,{headers:{'Cache-Control':'no-store'}});
 }
}
