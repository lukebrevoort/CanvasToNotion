/** Separately approved, one-use diagnostic. Never repairs the original admission. */
import type {RuntimeProfile} from './runtime-profile.js';
import type {DurableSqlStorage} from './sqlite-storage.js';
import type {ConfiguredCredentialOwner} from './configured-auth.js';
import {prepareInitialIdentityRecoveryPlan,type InitialIdentityRecoveryContext,type InitialIdentityRecoveryPlan} from './initial-identity-recovery-plan.js';
import type {BoundedJsonTransport} from './transport-core.js';
interface KV {get<T>(key:string):Promise<T|undefined>;put(key:string,value:unknown):Promise<void>}
export type InitialIdentityProbeStorage=DurableSqlStorage&KV&{getAlarm():Promise<number|null>;transaction<T>(f:(txn:KV)=>Promise<T>):Promise<T>};
const KEY='initial-identity-probe-v1';
const fail=():never=>{throw Error('Initial identity diagnostic refused; original outcome unresolved');};
export interface InitialIdentityProbeResult {identityMatches:boolean;httpStatus:number|null;diagnostic:ReturnType<BoundedJsonTransport['diagnostic']>}
interface Claim {version:1;phase:'claimed'|'recorded';plan:Readonly<InitialIdentityRecoveryPlan>;result?:InitialIdentityProbeResult}
const capabilities=new WeakMap<object,{storage:DurableSqlStorage;fingerprint:string;verify:()=>Promise<void>}>();
/** Credential owner only: consumes a module-minted capability, then rechecks the
 * original evidence after decryption and immediately before the fixed request. */
export async function consumeInitialIdentityProbeContext(context:object,storage:DurableSqlStorage,profile:RuntimeProfile):Promise<()=>Promise<void>>{
 const c=capabilities.get(context);if(!c||c.storage!==storage||c.fingerprint!==profile.fingerprint)fail();capabilities.delete(context);await c!.verify();return c!.verify;
}
export async function inspectInitialIdentityProbe(storage:Pick<KV,'get'>):Promise<Claim|undefined>{return storage.get<Claim>(KEY);}
export async function executeInitialIdentityProbe(storage:InitialIdentityProbeStorage,profile:RuntimeProfile,context:InitialIdentityRecoveryContext,owner:ConfiguredCredentialOwner,expectedPlanDigest:string,options:{fetch:typeof fetch;now:()=>number}):Promise<InitialIdentityProbeResult>{
 if(!/^[a-f0-9]{64}$/.test(expectedPlanDigest))fail();
 const plan=await prepareInitialIdentityRecoveryPlan(storage,profile,context);if(plan.planDigest!==expectedPlanDigest)fail();
 const claim:Claim={version:1,phase:'claimed',plan};
 await storage.transaction(async txn=>{if(await txn.get(KEY)!==undefined)fail();await txn.put(KEY,claim);});
 // Lost acknowledgment consumes the attempt; never mint credential authority.
 await storage.sync();
 const verify=async()=>{
  const stored=await storage.get<Claim>(KEY);
  if(JSON.stringify(stored)!==JSON.stringify(claim)||(await prepareInitialIdentityRecoveryPlan(storage,profile,context)).planDigest!==expectedPlanDigest)fail();
 };
 await verify();
 const capability=Object.freeze({});capabilities.set(capability,{storage,fingerprint:profile.fingerprint,verify});
 let result:InitialIdentityProbeResult;
 try{result=await owner.probeInitialCanvasIdentity(capability,options);}finally{capabilities.delete(capability);}
 await storage.transaction(async txn=>{if(JSON.stringify(await txn.get(KEY))!==JSON.stringify(claim))fail();await txn.put(KEY,{...claim,phase:'recorded',result});});
 await storage.sync();return result;
}

const CORRECTED_KEY='initial-identity-user-agent-probe-v1';
interface CorrectedClaim extends Claim {requestPolicy:'canvas-user-agent-v1';predecessorDigest:string}
const same=(a:unknown,b:unknown):boolean=>{
 const stable=(v:any):string=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?`[${v.map(stable).join(',')}]`:`{${Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')}}`;
 return stable(a)===stable(b);
};
export async function inspectCorrectedInitialIdentityProbe(storage:Pick<KV,'get'>):Promise<CorrectedClaim|undefined>{return storage.get<CorrectedClaim>(CORRECTED_KEY);}
/** Separate authorization and immutable claim for the documented User-Agent
 * request correction. This neither resets nor supersedes the original claim. */
export async function executeCorrectedInitialIdentityProbe(storage:InitialIdentityProbeStorage,profile:RuntimeProfile,context:InitialIdentityRecoveryContext,owner:ConfiguredCredentialOwner,expectedPlanDigest:string,options:{fetch:typeof fetch;now:()=>number}):Promise<InitialIdentityProbeResult>{
 if(!/^[a-f0-9]{64}$/.test(expectedPlanDigest))fail();
 const plan=await prepareInitialIdentityRecoveryPlan(storage,profile,context);if(plan.planDigest!==expectedPlanDigest)fail();
 const predecessor=await storage.get<Claim>(KEY);
 const required={version:1,phase:'recorded',plan,result:{identityMatches:false,httpStatus:403,diagnostic:{requestsUsed:1,requestsCompleted:1,requestsActive:0,unresolved:true,firstFailure:{code:'response',operationKind:'read',httpStatusClass:4}}}};
 if(!same(predecessor,required))fail();
 const encoded=JSON.stringify(predecessor);
 const predecessorDigest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(encoded))),b=>b.toString(16).padStart(2,'0')).join('');
 const claim:CorrectedClaim={version:1,phase:'claimed',plan,requestPolicy:'canvas-user-agent-v1',predecessorDigest};
 await storage.transaction(async txn=>{
  if(await txn.get(CORRECTED_KEY)!==undefined||JSON.stringify(await txn.get(KEY))!==encoded)fail();await txn.put(CORRECTED_KEY,claim);
 });
 await storage.sync();
 const verify=async()=>{
  if(JSON.stringify(await storage.get(CORRECTED_KEY))!==JSON.stringify(claim)||JSON.stringify(await storage.get(KEY))!==encoded||
   (await prepareInitialIdentityRecoveryPlan(storage,profile,context)).planDigest!==expectedPlanDigest)fail();
 };
 await verify();const capability=Object.freeze({});capabilities.set(capability,{storage,fingerprint:profile.fingerprint,verify});
 let result:InitialIdentityProbeResult;
 try{result=await owner.probeInitialCanvasIdentity(capability,options);}finally{capabilities.delete(capability);}
 await storage.transaction(async txn=>{
  if(JSON.stringify(await txn.get(CORRECTED_KEY))!==JSON.stringify(claim)||JSON.stringify(await txn.get(KEY))!==encoded)fail();
  await txn.put(CORRECTED_KEY,{...claim,phase:'recorded',result});
 });
 await storage.sync();return result;
}
