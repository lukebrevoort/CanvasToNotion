import {prepareNewAssignmentReadRecoveryPlan,executeNewAssignmentReadRecovery,verifyNewAssignmentReadRecoveryResume} from './new-assignment-read-recovery.js';
import {prepareCourseReadRecoveryPlan,executeCourseReadRecovery,verifyCourseReadRecoveryResume} from './course-read-recovery.js';
import {prepareSourceReadRecoveryPlan,executeSourceReadRecovery} from './source-read-recovery.js';
import {readLiveStatus,liveStatusCheckpoint,liveStatusPhases} from './live-status.js';
import {prepareInitialIdentityRecoveryPlan} from './initial-identity-recovery-plan.js';
import {executeInitialIdentityProbe,executeCorrectedInitialIdentityProbe,type InitialIdentityProbeStorage} from './initial-identity-probe.js';
import {ConfiguredCredentialOwner} from './configured-auth.js';
import {reconcileInitialIdentity} from './initial-identity-reconciliation.js';
import {exportCanonicalState} from './canonical-transfer.js';
import {createDurableSqlDatabase} from './canonical-sql.js';
import {validateHistoricalDisposition,type HistoricalDisposition} from './historical-disposition.js';
/** Temporary service-binding-only activation. Deploy only after approved live
 * preflight. Replace with configured-worker.ts after verification. Default HTTP
 * remains 404; this module has no import, credential creation or reset route. */
import {WorkerEntrypoint} from 'cloudflare:workers';
import {ConfiguredCanvasSyncObject as SyncObject,type Bindings} from './configured-worker.js';
import {createRuntimeProfile} from './runtime-profile.js';
interface Manifest {version:1|2;accountId:string;objectName:string;objectId:string;profileFingerprint:string;snapshotDigest:string;nonce:string;issuedAt:number;expiresAt:number;cutoverReference:string;historicalDisposition?:HistoricalDisposition}
interface Env extends Bindings {
 SYNC_ACCOUNT_ID?:string;ACTIVATION_MANIFEST?:string;ACTIVATION_CAPABILITY?:string;
 SYNC_OBJECT:{idFromName(n:string):{toString():string};get(id:unknown):{fetch(r:Request):Promise<Response>}};
}
const deny=()=>{throw Error('Private activation refused');};
const hex=(x:unknown,n:number)=>typeof x==='string'&&new RegExp(`^[a-f0-9]{${n}}$`).test(x);
function manifest(env:Env):Manifest{
 if(env.SYNC_ENABLED!=='true'||!env.ACTIVATION_MANIFEST||!hex(env.ACTIVATION_CAPABILITY,64))deny();
 const m=JSON.parse(env.ACTIVATION_MANIFEST!) as Manifest,now=Date.now();
 if(!m||Object.keys(m).sort().join(',')!==['accountId','cutoverReference','expiresAt','issuedAt','nonce','objectId','objectName','profileFingerprint','snapshotDigest','version',...(m.version===2?['historicalDisposition']:[])].sort().join(',')||
 ![1,2].includes(m.version)||!hex(m.accountId,32)||m.accountId!==env.SYNC_ACCOUNT_ID||!hex(m.objectId,64)||!hex(m.profileFingerprint,64)||!hex(m.snapshotDigest,64)||!hex(m.nonce,64)||
 !/^[-A-Za-z0-9_]{1,80}$/.test(m.objectName)||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(m.cutoverReference)||
 !Number.isSafeInteger(m.issuedAt)||!Number.isSafeInteger(m.expiresAt)||m.issuedAt>now||m.expiresAt<=now||m.expiresAt-m.issuedAt>3600000)deny();
 if(m.version===2){validateHistoricalDisposition(m.historicalDisposition,m);if(Date.parse(m.historicalDisposition!.decidedAt)>m.issuedAt)deny();}
 return m;
}
async function authorized(request:Request,env:Env){
 const path=new URL(request.url).pathname;
 if(!(request.method==='POST'&&['/activate','/identity-probe','/identity-user-agent-probe','/reconcile-identity','/resume-reconciled-identity','/recover-source-list','/resume-source-list','/recover-course-read','/resume-course-read','/recover-new-assignment-read','/resume-new-assignment-read'].includes(path)||request.method==='GET'&&['/live-status','/identity-recovery-plan','/identity-reconciliation-proof','/source-read-recovery-plan','/course-read-recovery-plan','/new-assignment-read-recovery-plan'].includes(path))||request.headers.has('Origin')||
 request.headers.get('Authorization')!==`Bearer ${env.ACTIVATION_CAPABILITY}`)deny();
 if(['/identity-probe','/identity-user-agent-probe','/reconcile-identity','/resume-reconciled-identity','/recover-source-list','/resume-source-list','/recover-course-read','/resume-course-read','/recover-new-assignment-read','/resume-new-assignment-read'].includes(path)){
  await probeDigest(request.clone());return manifest(env);
 }
 // Service bindings may represent an empty POST as an empty stream. Validate a
 // clone so the independently checking DO can receive the original request.
 const body=request.clone().body;if(body){const reader=body.getReader();try{
  let ended=false;for(let n=0;n<8;n++){const chunk=await reader.read();if(chunk.done){ended=true;break;}if(chunk.value.byteLength)deny();}if(!ended)deny();
 }finally{void reader.cancel().catch(()=>{});}}
 return manifest(env);
}
async function probeDigest(request:Request):Promise<Record<string,string>>{
 if(request.headers.get('Content-Type')!=='application/json'||!request.body)deny();
 const reader=request.body!.getReader();let text='',size=0,count=0;const chunks:Uint8Array[]=[];
 let timer:ReturnType<typeof setTimeout>;const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Private body deadline')),3000);});
 try{for(;;){const p=await Promise.race([reader.read(),deadline]);if(p.done)break;if(++count>264)deny();size+=p.value.byteLength;if(size>256)deny();chunks.push(p.value);}}finally{clearTimeout(timer!);void reader.cancel().catch(()=>{});}
 const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length;}text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
 const path=new URL(request.url).pathname,keys=path==='/reconcile-identity'?['correctiveProbeDigest','planDigest']:path==='/resume-reconciled-identity'?['auditDigest']:['/resume-source-list','/resume-course-read','/resume-new-assignment-read'].includes(path)?['auditDigest','planDigest']:['planDigest'];
 const value=JSON.parse(text);if(!value||Object.keys(value).sort().join(',')!==keys.join(',')||Object.values(value).some(v=>!hex(v,64)))deny();return value;
}
type State={id:{toString():string};storage:InitialIdentityProbeStorage&ConstructorParameters<typeof SyncObject>[0]['storage'];blockConcurrencyWhile<T>(callback:()=>Promise<T>):Promise<T>};
export class ConfiguredCanvasSyncObject extends SyncObject {
 private control:Promise<void>=Promise.resolve();
 constructor(private state:State,private bindings:Env){super(state,bindings);}
 override fetch(request?:Request):Promise<Response>{
  const pending=this.control.then(async()=>{try{
   if(!request)deny();const m=await authorized(request!,this.bindings);
   if(this.state.id.toString()!==m.objectId||!this.bindings.SYNC_PROFILE)deny();
   const profile=await createRuntimeProfile(JSON.parse(this.bindings.SYNC_PROFILE!));if(profile.fingerprint!==m.profileFingerprint)deny();
   const provisioned=await this.state.storage.get<{phase:string;digest:string}>('private-provisioning-claim-v1');
   if(provisioned?.phase!=='complete'||provisioned.digest!==m.snapshotDigest)deny();
   const path=new URL(request!.url).pathname;
   if(['/identity-recovery-plan','/identity-reconciliation-proof','/source-read-recovery-plan','/course-read-recovery-plan','/new-assignment-read-recovery-plan','/identity-probe','/identity-user-agent-probe','/reconcile-identity','/resume-reconciled-identity','/recover-source-list','/resume-source-list','/recover-course-read','/resume-course-read','/recover-new-assignment-read','/resume-new-assignment-read'].includes(path)){
    const claim=await this.state.storage.get<{nonce:string;digest:string;phase:string}>('private-activation-claim-v1');
    if(claim?.nonce!==m.nonce||claim.digest!==m.snapshotDigest||claim.phase!=='claimed'||!this.bindings.SYNC_KEY_VERSION)deny();
    const context={objectId:m.objectId,snapshotDigest:m.snapshotDigest,cutoverReference:m.cutoverReference,keyVersion:this.bindings.SYNC_KEY_VERSION!,historicalDisposition:m.historicalDisposition};
    const courseContext={...context,expectedRunId:45,expectedRuntimeRevision:92};
    const assignmentContext={...context,expectedRunId:45,expectedRuntimeRevision:98,expectedAssignmentId:712641,expectedPendingRevision:'845484f8-2c98-4b06-8378-5c1b544b744c'};
    if(path==='/new-assignment-read-recovery-plan'){
     const result=await prepareNewAssignmentReadRecoveryPlan(this.state.storage,profile,assignmentContext);manifest(this.bindings);
     return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/course-read-recovery-plan'){
     const result=await prepareCourseReadRecoveryPlan(this.state.storage,profile,courseContext);manifest(this.bindings);
     return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/source-read-recovery-plan'){
     const result=await prepareSourceReadRecoveryPlan(this.state.storage,profile,context);manifest(this.bindings);
     return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/identity-reconciliation-proof'){
     const plan=await prepareInitialIdentityRecoveryPlan(this.state.storage,profile,context);
     const proof=await this.state.storage.get<any>('initial-identity-user-agent-probe-v1');
     if(proof?.phase!=='recorded'||proof.plan?.planDigest!==plan.planDigest||proof.result?.identityMatches!==true||proof.result?.httpStatus!==200||proof.result?.diagnostic?.unresolved!==false)deny();
     const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(proof)));
     manifest(this.bindings);return Response.json({planDigest:plan.planDigest,correctiveProbeDigest:Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')},{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/identity-recovery-plan'){
     const result=await prepareInitialIdentityRecoveryPlan(this.state.storage,profile,context);await authorized(request!,this.bindings);
     return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    const input=await probeDigest(request!);
    if(path==='/resume-new-assignment-read'){
     const result=await this.state.blockConcurrencyWhile(async()=>{
      const status=await verifyNewAssignmentReadRecoveryResume(this.state.storage,profile,assignmentContext,{planDigest:input.planDigest!,auditDigest:input.auditDigest!});
      const key=`private-new-assignment-read-resume:${input.planDigest}`;if(await this.state.storage.get(key)!==undefined)deny();
      manifest(this.bindings);await this.state.storage.put(key,{auditDigest:input.auditDigest,phase:'claimed'});await this.state.storage.sync();
      this.discardReconciledRuntime();if(await this.state.storage.getAlarm()!==null)deny();manifest(this.bindings);
      await this.state.storage.setAlarm(Math.max(Date.now(),status.dueAt));return {status:'new-assignment-read-alarm-armed',auditDigest:input.auditDigest};
     });return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/resume-course-read'){
     const result=await this.state.blockConcurrencyWhile(async()=>{
      const status=await verifyCourseReadRecoveryResume(this.state.storage,profile,courseContext,{planDigest:input.planDigest!,auditDigest:input.auditDigest!});
      const key=`private-course-read-resume:${input.planDigest}`;if(await this.state.storage.get(key)!==undefined)deny();
      manifest(this.bindings);await this.state.storage.put(key,{auditDigest:input.auditDigest,phase:'claimed'});await this.state.storage.sync();
      this.discardReconciledRuntime();if(await this.state.storage.getAlarm()!==null)deny();manifest(this.bindings);
      await this.state.storage.setAlarm(Math.max(Date.now(),status.dueAt));return {status:'course-read-alarm-armed',auditDigest:input.auditDigest};
     });return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/resume-source-list'){
     const result=await this.state.blockConcurrencyWhile(async()=>{
      const rows=this.state.storage.sql.exec<{name:string;document:string}>("SELECT name,document FROM source_list_read_recovery_v1 WHERE plan_digest=?",input.planDigest!).toArray();
      const byName=Object.fromEntries(rows.map(r=>[r.name,r.document]));if(!byName.result||!byName.claim||!byName['verified-source'])deny();
      const receipt=JSON.parse(byName.result!),claim=JSON.parse(byName.claim!);
      if(receipt.phase!=='reconciled'||receipt.auditDigest!==input.auditDigest||receipt.planDigest!==input.planDigest||claim.plan?.planDigest!==input.planDigest||claim.plan?.profileFingerprint!==profile.fingerprint)deny();
      const status=await readLiveStatus(this.state.storage,profile,m);
      if(status.state!=='ready'||status.revision!==claim.plan.runtimeRevision+1||status.currentRun.id!==claim.plan.runId||`CF_cycle_${status.cycle}`!==claim.plan.cycleId||status.wake.phase!=='ready'||status.alarm!==null||!['source','course'].includes(status.stage))deny();
      const source=this.state.storage.sql.exec<{document:string}>('SELECT document FROM configured_canonical_cycle_v1 WHERE slot=1').toArray();
      if(source.length!==1||source[0]!.document!==byName['verified-source']||(await exportCanonicalState(createDurableSqlDatabase(this.state.storage),profile)).digest!==claim.plan.canonicalDigest)deny();
      const key=`private-source-read-resume:${input.planDigest}`;if(await this.state.storage.get(key)!==undefined)deny();
      manifest(this.bindings);await this.state.storage.put(key,{auditDigest:input.auditDigest,phase:'claimed'});await this.state.storage.sync();
      this.discardReconciledRuntime();if(await this.state.storage.getAlarm()!==null)deny();manifest(this.bindings);
      await this.state.storage.setAlarm(Math.max(Date.now(),status.wake.dueAt));return {status:'source-list-alarm-armed',auditDigest:input.auditDigest};
     });return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/reconcile-identity'){
     // The blocked wake has no alarm. Exclude all other DO events while exact
     // preimages and corrected evidence are checked and committed atomically.
     const result=await this.state.blockConcurrencyWhile(async()=>{
      manifest(this.bindings);
      const receipt=await reconcileInitialIdentity(this.state.storage,profile,context,{planDigest:input.planDigest!,correctiveProbeDigest:input.correctiveProbeDigest!,authorizationReference:'CF_parent_authorized_initial_get_reconciliation_20261104',now:Date.now(),assertAuthorized:()=>{manifest(this.bindings);}});
      this.discardReconciledRuntime();return receipt;
     });
     return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/resume-reconciled-identity'){
     const result=await this.state.blockConcurrencyWhile(async()=>{
      const rows=this.state.storage.sql.exec<{document:string}>("SELECT document FROM initial_identity_reconciliation_v1 WHERE name='summary'").toArray();if(rows.length!==1)deny();
      const audit=JSON.parse(rows[0]!.document);if(audit.auditDigest!==input.auditDigest||audit.originalOutcome!=='unresolved'||audit.plan?.profileFingerprint!==profile.fingerprint)deny();
      const status=await readLiveStatus(this.state.storage,profile,m);
      if(status.state!=='ready'||status.revision!==1||status.cycle!==0||status.completedNewCycles!==0||status.stage!=='source'||status.sourcePhase!=='courses'||status.wake.phase!=='ready'||status.alarm!==null)deny();
      if((await exportCanonicalState(createDurableSqlDatabase(this.state.storage),profile)).digest!==audit.plan.initializedDigest)deny();
      const key='private-identity-reconciliation-resume-v1';if(await this.state.storage.get(key)!==undefined)deny();
      manifest(this.bindings);await this.state.storage.put(key,{auditDigest:input.auditDigest,phase:'claimed'});await this.state.storage.sync();
      this.discardReconciledRuntime();
      // A fresh runtime is constructed on the next alarm.
      // No uncertain operation is replayed by this scheduling-only action.
      if(await this.state.storage.getAlarm()!==null)deny();manifest(this.bindings);
      await this.state.storage.setAlarm(Math.max(Date.now(),status.wake.dueAt));
      return {status:'reconciled-alarm-armed',auditDigest:input.auditDigest};
     });
     return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    const expected=input.planDigest!;
    if(!this.bindings.SYNC_ENVELOPE_KEY||!/^[A-Za-z0-9+/]{43}=$/.test(this.bindings.SYNC_ENVELOPE_KEY))deny();
    const bytes=Uint8Array.from(atob(this.bindings.SYNC_ENVELOPE_KEY!),c=>c.charCodeAt(0));
    const key=await crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);bytes.fill(0);
    const owner=new ConfiguredCredentialOwner(this.state.storage,profile,key,this.bindings.SYNC_KEY_VERSION!);
    if(path==='/recover-new-assignment-read'){
     const result=await this.state.blockConcurrencyWhile(async()=>{
      const receipt=await executeNewAssignmentReadRecovery(this.state.storage,profile,assignmentContext,owner,{planDigest:expected,authorizationReference:'CF_parent_authorized_new_assignment_read_recovery_20261104'},
       {fetch:(url,init)=>{manifest(this.bindings);return globalThis.fetch(url,init);},now:()=>Date.now(),assertAuthorized:()=>{manifest(this.bindings);}});
      if(receipt.phase==='reconciled')this.discardReconciledRuntime();return receipt;
     });return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/recover-course-read'){
     const result=await this.state.blockConcurrencyWhile(async()=>{
      const receipt=await executeCourseReadRecovery(this.state.storage,profile,courseContext,owner,{planDigest:expected,authorizationReference:'CF_parent_authorized_course_read_recovery_20261104'},
       {fetch:(url,init)=>{manifest(this.bindings);return globalThis.fetch(url,init);},now:()=>Date.now(),assertAuthorized:()=>{manifest(this.bindings);}});
      if(receipt.phase==='reconciled')this.discardReconciledRuntime();return receipt;
     });return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/recover-source-list'){
     const result=await this.state.blockConcurrencyWhile(async()=>{
      const receipt=await executeSourceReadRecovery(this.state.storage,profile,context,owner,{planDigest:expected,authorizationReference:'CF_parent_authorized_source_list_get_recovery_20261104'},
       {fetch:(url,init)=>{manifest(this.bindings);return globalThis.fetch(url,init);},now:()=>Date.now(),dependencies:{now:()=>new Date().toISOString(),randomUUID:()=>crypto.randomUUID()},assertAuthorized:()=>{manifest(this.bindings);}});
      if(receipt.phase==='reconciled')this.discardReconciledRuntime();return receipt;
     });return Response.json(result,{headers:{'Cache-Control':'no-store'}});
    }
    const execute=path==='/identity-user-agent-probe'?executeCorrectedInitialIdentityProbe:executeInitialIdentityProbe;
    const result=await execute(this.state.storage,profile,context,owner,expected,{fetch:(input,init)=>{manifest(this.bindings);return globalThis.fetch(input,init);},now:()=>Date.now()});
    return Response.json(result,{headers:{'Cache-Control':'no-store'}});
   }
   if(request!.method==='GET'){
    const claim=await this.state.storage.get<{nonce:string;digest:string;phase:string}>('private-activation-claim-v1');
    if(claim?.nonce!==m.nonce||claim.digest!==m.snapshotDigest||claim.phase!=='claimed')deny();
    const result=await readLiveStatus(this.state.storage,profile,m);
    await authorized(request!,this.bindings);
    return Response.json(result,{headers:{'Cache-Control':'no-store'}});
   }
   // Preserve V1's claim-before-runtime-construction failure semantics. V2 has
   // additional explicit-plan preflight before consuming its activation claim.
   const runtime=m.version===2?await this.runtime():undefined;
   if(runtime)await runtime.inspectInitial(m.snapshotDigest,m.cutoverReference,m.historicalDisposition);
   const key='private-activation-claim-v1';if(await this.state.storage.get(key)!==undefined)deny();
   // Claim before arming. An uncertain response or alarm failure never permits retry.
   await this.state.storage.put(key,{nonce:m.nonce,digest:m.snapshotDigest,phase:'claimed'});await this.state.storage.sync();
   await authorized(request!,this.bindings);
   await(runtime??await this.runtime()).armInitial(m.snapshotDigest,m.cutoverReference,this.state.storage,m.expiresAt,m.historicalDisposition);
   return Response.json({status:'initial-alarm-armed',objectId:m.objectId,profileFingerprint:m.profileFingerprint});
  }catch(error){
   let checkpoint:string|undefined;
   if(request?.method==='GET'&&new URL(request.url).pathname==='/live-status'&&liveStatusCheckpoint(error)){
    try{await authorized(request,this.bindings);checkpoint=liveStatusCheckpoint(error);}catch{/* Expired/invalid authority exposes no diagnostic. */}
   }
   return Response.json({error:'Private activation refused; inspect cutover evidence',...(checkpoint?{checkpoint,...(liveStatusPhases(error)?{phases:liveStatusPhases(error)}:{})}:{})},{status:409,headers:{'Cache-Control':'no-store'}});
  }});
  this.control=pending.then(()=>undefined,()=>undefined);return pending;
 }
}
export class PrivateActivation extends WorkerEntrypoint<Env>{
 async fetch(request:Request):Promise<Response>{try{
  const m=await authorized(request,this.env),id=this.env.SYNC_OBJECT.idFromName(m.objectName);if(id.toString()!==m.objectId)deny();
  return await this.env.SYNC_OBJECT.get(id).fetch(request);
 }catch{return Response.json({error:'Private activation refused'},{status:409});}}
}
export default {async fetch(){return new Response('Not found',{status:404});},async scheduled(){}};
