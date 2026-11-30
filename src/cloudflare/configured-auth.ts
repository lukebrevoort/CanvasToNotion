import {consumeNewAssignmentReadRecoveryContext} from './new-assignment-read-recovery.js';
import {consumeCourseReadRecoveryContext} from './course-read-recovery.js';
import {reconcileConfiguredCourseReadOnly,verifyNewConfiguredAssignmentProjection} from './configured-projection.js';
import type {ConfiguredPageEvidence} from './provider-readback.js';
import {consumeSourceReadRecoveryContext} from './source-read-recovery.js';
import {ConfiguredCanonicalCycle,type CanonicalCycleState} from './canonical-cycle.js';
import {createCanvasProvider,createNotionProvider} from './providers.js';
import type {StoreDependencies} from '../store/core.js';
import {CANVAS_USER_AGENT} from "./canvas-user-agent.js";
import {consumeInitialIdentityProbeContext,type InitialIdentityProbeResult} from './initial-identity-probe.js';
/** Internal encrypted credential owner. No global fetch, automatic refresh,
 * provisioning endpoint, activation, retries or plaintext diagnostic output.
 * Initialization is a provisioning action requiring separate authorization. */
import { CompactConfiguredJournal, configuredJournalBinding, type CompactHandle, type CompactOperation, type CompactReceipt } from './compact-journal.js';
import { assertRuntimeProfile, type RuntimeProfile } from './runtime-profile.js';
import { assertRuntimeNamespace } from './runtime-namespace.js';
import type { DurableSqlStorage } from './sqlite-storage.js';
import { BoundedJsonTransport } from './transport-core.js';
interface Credentials { canvasAccessToken:string; canvasRefreshToken:string; canvasClientId:string; canvasClientSecret:string; canvasExpiresAt:number; notionAccessToken:string }
interface RecordState { schemaVersion:1; profileFingerprint:string; keyVersion:string; generation:number; phase:'ready'|'refreshing'; iv:string; ciphertext:string }
const TABLE='configured_credentials_v1';
function fail():never{throw Error('Configured credential operation refused');}
const token=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=8192&&!/[\s\x00-\x1f\x7f]/.test(x);
const generation=(x:number)=>Number.isSafeInteger(x)&&x>=0&&x<Number.MAX_SAFE_INTEGER;
function credentials(x:Credentials):Credentials{
  if(!x||Object.keys(x).sort().join(',')!==['canvasAccessToken','canvasRefreshToken','canvasClientId','canvasClientSecret','canvasExpiresAt','notionAccessToken'].sort().join(',')||
    Object.values(Object.getOwnPropertyDescriptors(x)).some(d=>!Object.hasOwn(d,'value'))||
    ![x.canvasAccessToken,x.canvasRefreshToken,x.canvasClientId,x.canvasClientSecret,x.notionAccessToken].every(token)||!Number.isSafeInteger(x.canvasExpiresAt)||x.canvasExpiresAt<0)fail();
  return {...x};
}
const encode=(bytes:Uint8Array)=>btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(''));
function decode(s:string):Uint8Array<ArrayBuffer>{if(typeof s!=='string'||s.length>100000)fail();try{return Uint8Array.from(atob(s),x=>x.charCodeAt(0));}catch{return fail();}}
async function digest(value:unknown){const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');}
export class ConfiguredCredentialOwner {
  private tail:Promise<void>=Promise.resolve();private failed=false;
  constructor(private readonly storage:DurableSqlStorage,private readonly profile:RuntimeProfile,private readonly key:CryptoKey,private readonly keyVersion:string){
    assertRuntimeProfile(profile);
    if(key.type!=='secret'||key.algorithm.name!=='AES-GCM'||!key.usages.includes('encrypt')||!key.usages.includes('decrypt')||typeof keyVersion!=='string'||!/^[-A-Za-z0-9_]{1,80}$/.test(keyVersion))fail();
  }
  private serial<T>(f:()=>Promise<T>):Promise<T>{const p=this.tail.then(()=>{if(this.failed)fail();return f();});this.tail=p.then(()=>undefined,()=>undefined);return p;}
  private read():RecordState{
    assertRuntimeNamespace(this.storage,true);
    const raw=this.storage.sql.exec<{document:string}>(`SELECT document FROM ${TABLE} WHERE slot=1`).toArray()[0];
    if(!raw)fail();const r=JSON.parse(raw.document) as RecordState;
    if(r.schemaVersion!==1||r.profileFingerprint!==this.profile.fingerprint||r.keyVersion!==this.keyVersion||!generation(r.generation)||!['ready','refreshing'].includes(r.phase))fail();
    return r;
  }
  private aad(g:number){return new TextEncoder().encode(JSON.stringify({schema:'configured-auth-v1',profile:this.profile.fingerprint,keyVersion:this.keyVersion,generation:g}));}
  private async seal(c:Credentials,g:number):Promise<RecordState>{
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:this.aad(g)},this.key,new TextEncoder().encode(JSON.stringify(credentials(c))));
    return {schemaVersion:1,profileFingerprint:this.profile.fingerprint,keyVersion:this.keyVersion,generation:g,phase:'ready',iv:encode(iv),ciphertext:encode(new Uint8Array(ciphertext))};
  }
  private async open(r:RecordState):Promise<Credentials>{
    try{const plaintext=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(r.iv),additionalData:this.aad(r.generation)},this.key,decode(r.ciphertext));return credentials(JSON.parse(new TextDecoder().decode(plaintext)));}catch{return fail();}
  }
  private put(r:RecordState){this.storage.sql.exec(`INSERT INTO ${TABLE}(slot,document) VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document`,JSON.stringify(r));}
  private async sync(){try{await this.storage.sync();}catch{this.failed=true;throw Error('Configured credential durability uncertain');}}
  async initialize(input:Credentials):Promise<void>{
    const captured=credentials(input);
    return this.serial(async()=>{
      const record=await this.seal(captured,0);
      this.storage.transactionSync(()=>{
        assertRuntimeNamespace(this.storage,true);
        if(this.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?",TABLE).toArray().length)fail();
        this.storage.sql.exec(`CREATE TABLE ${TABLE}(slot INTEGER PRIMARY KEY CHECK(slot=1),document TEXT NOT NULL)`);this.put(record);
      });await this.sync();
    });
  }
  async inspect():Promise<{generation:number;phase:'ready'|'refreshing';profileFingerprint:string;keyVersion:string}>{return this.serial(async()=>{const r=this.read();return {generation:r.generation,phase:r.phase,profileFingerprint:r.profileFingerprint,keyVersion:r.keyVersion};});}
  /** Read-only validity decision; refresh still requires its own admission. */
  async canvasNeedsRefresh(now:number,minValidityMs:number):Promise<boolean>{return this.serial(async()=>{
    if(!Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(minValidityMs)||minValidityMs<1||minValidityMs>300000)fail();
    const r=this.read();if(r.phase!=='ready')fail();return (await this.open(r)).canvasExpiresAt-now<minValidityMs;
  });}
  /** One fixed diagnostic GET; no token callback, refresh or journal mutation. */
  async probeInitialCanvasIdentity(context:object,options:{fetch:typeof fetch;now:()=>number}):Promise<InitialIdentityProbeResult>{
    return this.serial(async()=>{
      const verify=await consumeInitialIdentityProbeContext(context,this.storage,this.profile);
      const before=this.read();if(before.phase!=='ready'||before.generation!==0)fail();
      const c=await this.open(before);await verify();
      const time=options.now();
      if(!Number.isSafeInteger(time)||time<0||c.canvasExpiresAt-time<30000||JSON.stringify(this.read())!==JSON.stringify(before))fail();
      let httpStatus:number|null=null;
      const fetch:typeof globalThis.fetch=async(input,init)=>{const response=await options.fetch(input,init);const status=response.status;if(Number.isInteger(status)&&status>=100&&status<=599)httpStatus=status;return response;};
      const transport=new BoundedJsonTransport({origin:this.profile.canvasOrigin,notion:false,userAgent:CANVAS_USER_AGENT,authorization:()=>`Bearer ${c.canvasAccessToken}`,fetch,requestBudget:1,timeoutMs:10000,operationTimeoutMs:20000,maxResponseBytes:32768});
      let identityMatches=false;
      try{
        const response=await transport.request({url:this.profile.canvasOrigin+'/api/v1/users/self',method:'GET'}) as any;
        identityMatches=!!response&&Number.isSafeInteger(response.id)&&response.id===this.profile.canvasUserId;
        if(!identityMatches)transport.rejectProviderResponse();
        transport.assertOperationComplete();
      }catch{identityMatches=false;}
      return {identityMatches,httpStatus,diagnostic:transport.diagnostic()};
    });
  }
  /** Capability-gated recovery of the exact admitted list GET; no refresh. */
  async recoverSourceListRead(context:object,options:{fetch:typeof fetch;now:()=>number;dependencies:StoreDependencies}):Promise<{source:CanonicalCycleState|null;horizonExpired:boolean;diagnostic:ReturnType<BoundedJsonTransport['diagnostic']>}>{
    return this.serial(async()=>{
      const authority=await consumeSourceReadRecoveryContext(context,this.storage,this.profile);
      const before=this.read();if(before.phase!=='ready'||before.generation!==authority.generation)fail();
      const c=await this.open(before);await authority.verify();
      const time=options.now();if(!Number.isSafeInteger(time)||time<0||JSON.stringify(this.read())!==JSON.stringify(before))fail();
      const provider=createCanvasProvider(this.profile,{canvasAccessToken:c.canvasAccessToken},{fetch:options.fetch,requestBudget:1,operationTimeoutMs:20000,timeoutMs:10000,maxResponseBytes:1048576});
      const cycle=new ConfiguredCanonicalCycle(this.storage,options.dependencies,this.profile);
      let source:CanonicalCycleState|null=null;
      try{source=await cycle.retryRead(authority.expected,provider);provider.assertOperationComplete();}catch{source=null;}
      return {source,horizonExpired:c.canvasExpiresAt<=time,diagnostic:provider.diagnostic()};
    });
  }
  /** Fixed read-only Notion course verification; never replays a mutation. */
  async recoverCourseReadOnly(context:object,options:{fetch:typeof fetch;now:()=>number}):Promise<{proof:{pageId:string;evidence:ConfiguredPageEvidence}|null;diagnostic:ReturnType<BoundedJsonTransport['diagnostic']>}>{
    return this.serial(async()=>{
      const authority=await consumeCourseReadRecoveryContext(context,this.storage,this.profile);
      const before=this.read();if(before.phase!=='ready'||before.generation!==authority.generation)fail();
      const c=await this.open(before);await authority.verify();
      const time=options.now();if(!Number.isSafeInteger(time)||time<0||JSON.stringify(this.read())!==JSON.stringify(before))fail();
      const sourcePath=`/v1/data_sources/${this.profile.coursesDsId}`;
      const fetch:typeof globalThis.fetch=async(input,init)=>{
        const url=new URL(String(input)),method=init?.method??'GET';
        if(url.origin!==this.profile.notionOrigin||url.search||url.hash)fail();
        if(method==='GET'){
          if(url.pathname!==sourcePath&&!/^\/v1\/pages\/[a-f0-9-]{32,36}$/i.test(url.pathname))fail();
          if(init?.body!=null)fail();
        }else if(method==='POST'&&url.pathname===sourcePath+'/query'){
          if(typeof init?.body!=='string')fail();
          let body:any;try{body=JSON.parse(init.body);}catch{fail();}
          if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['filter','page_size','start_cursor'].includes(k))||
            JSON.stringify(body.filter)!==JSON.stringify({property:'CourseID',number:{equals:authority.course.canvas_id}})||body.page_size!==100||
            body.start_cursor!==undefined&&(typeof body.start_cursor!=='string'||!body.start_cursor||body.start_cursor.length>1024))fail();
        }else fail();
        return options.fetch(input,init);
      };
      const provider=createNotionProvider(this.profile,{notionAccessToken:c.notionAccessToken},{fetch,requestBudget:50,operationTimeoutMs:20000,timeoutMs:10000,maxResponseBytes:1048576});
      let proof:{pageId:string;evidence:ConfiguredPageEvidence}|null=null;
      try{proof=await reconcileConfiguredCourseReadOnly(provider,this.profile,authority.course);provider.assertOperationComplete();}catch{proof=null;}
      return {proof,diagnostic:provider.diagnostic()};
    });
  }
  /** Read-only verification of one exact NEW pending assignment. Historical
   * preservation is not inferred from a missing pre-mutation observation. */
  async recoverNewAssignmentReadOnly(context:object,options:{fetch:typeof fetch;now:()=>number}):Promise<{proof:{pageId:string;evidence:ConfiguredPageEvidence}|null;diagnostic:ReturnType<BoundedJsonTransport['diagnostic']>}>{
    return this.serial(async()=>{
      const authority=await consumeNewAssignmentReadRecoveryContext(context,this.storage,this.profile);
      const before=this.read();if(before.phase!=='ready'||before.generation!==authority.generation)fail();
      const c=await this.open(before);await authority.verify();
      const time=options.now();if(!Number.isSafeInteger(time)||time<0||JSON.stringify(this.read())!==JSON.stringify(before)||authority.pending.is_new!==1||authority.pending.assignment_id!==authority.row.canvas_id)fail();
      const sourcePath=`/v1/data_sources/${this.profile.assignmentsDsId}`;
      const fetch:typeof globalThis.fetch=async(input,init)=>{
        const url=new URL(String(input)),method=init?.method??'GET';
        if(url.origin!==this.profile.notionOrigin||url.hash)fail();
        if(method==='GET'){
          const blocks=/^\/v1\/blocks\/[a-f0-9-]{32,36}\/children$/i.test(url.pathname);
          if(url.pathname!==sourcePath&&!/^\/v1\/pages\/[a-f0-9-]{32,36}$/i.test(url.pathname)&&!blocks)fail();
          if(init?.body!=null||!blocks&&url.search)fail();
          if(blocks){
            if([...url.searchParams.keys()].some(k=>!['page_size','start_cursor'].includes(k))||url.searchParams.getAll('page_size').length!==1||url.searchParams.get('page_size')!=='100'||url.searchParams.getAll('start_cursor').length>1)fail();
            const cursor=url.searchParams.get('start_cursor');if(cursor!==null&&(!cursor||cursor.length>1024))fail();
          }
        }else if(method==='POST'&&url.pathname===sourcePath+'/query'&&!url.search){
          if(typeof init?.body!=='string')fail();let body:any;try{body=JSON.parse(init.body);}catch{fail();}
          if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['filter','page_size','start_cursor'].includes(k))||
            JSON.stringify(body.filter)!==JSON.stringify({property:'AssignmentID',number:{equals:authority.row.canvas_id}})||body.page_size!==100||
            body.start_cursor!==undefined&&(typeof body.start_cursor!=='string'||!body.start_cursor||body.start_cursor.length>1024))fail();
        }else fail();
        return options.fetch(input,init);
      };
      const provider=createNotionProvider(this.profile,{notionAccessToken:c.notionAccessToken},{fetch,requestBudget:50,operationTimeoutMs:20000,timeoutMs:10000,maxResponseBytes:1048576});
      let proof:{pageId:string;evidence:ConfiguredPageEvidence}|null=null;
      try{proof=await verifyNewConfiguredAssignmentProjection(provider,this.profile,{row:authority.row,pending:authority.pending,coursePageId:authority.coursePageId,courseLabel:authority.courseLabel});provider.assertOperationComplete();}catch{proof=null;}
      return {proof,diagnostic:provider.diagnostic()};
    });
  }
  async refreshPlan(expectedGeneration:number):Promise<CompactOperation>{
    if(!generation(expectedGeneration))fail();
    return {kind:'refresh',targetId:'CF_canvas_oauth',requestDigest:await digest({schema:'configured-canvas-refresh-v1',profileFingerprint:this.profile.fingerprint,authGeneration:expectedGeneration})};
  }
  private async assertJournal(journal:CompactConfiguredJournal,handle:CompactHandle){
    const expected=configuredJournalBinding(this.profile);
    if(handle.accountId!==expected.accountId||handle.sourceId!==expected.sourceId||handle.destinationId!==expected.destinationId)fail();
    await journal.assertOwnedAdmission(handle);
  }
  async refresh(journal:CompactConfiguredJournal,handle:CompactHandle,index:number,expectedGeneration:number,options:{fetch:typeof fetch;now:()=>number;timeoutMs?:number}):Promise<CompactReceipt>{
    return this.serial(async()=>{
      await this.assertJournal(journal,handle);
      const expected=await this.refreshPlan(expectedGeneration),before=this.read();
      if(before.phase!=='ready'||before.generation!==expectedGeneration||expectedGeneration>=Number.MAX_SAFE_INTEGER-1)fail();
      const old=await this.open(before);
      return journal.execute(handle,index,async operation=>{
        if(JSON.stringify(operation)!==JSON.stringify(expected))fail();
        this.storage.transactionSync(()=>{if(JSON.stringify(this.read())!==JSON.stringify(before))fail();this.put({...before,phase:'refreshing'});});await this.sync();
        const transport=new BoundedJsonTransport({origin:this.profile.canvasOrigin,notion:false,userAgent:CANVAS_USER_AGENT,fetch:options.fetch,requestBudget:1,timeoutMs:options.timeoutMs,operationTimeoutMs:30000,maxResponseBytes:32768});
        const started=options.now();if(!Number.isSafeInteger(started)||started<0)fail();
        const response=await transport.request({url:`${this.profile.canvasOrigin}/login/oauth2/token`,method:'POST',json:{grant_type:'refresh_token',client_id:old.canvasClientId,client_secret:old.canvasClientSecret,refresh_token:old.canvasRefreshToken}}) as any;
        if(!response||!token(response.access_token)||response.token_type!==undefined&&String(response.token_type).toLowerCase()!=='bearer'||response.refresh_token!==undefined&&!token(response.refresh_token))fail();
        // Canvas omits expires_in for some non-auto-expiring developer keys.
        // Missing ONLY: one-hour local refresh/revalidation horizon, not a claim
        // of server-side expiry. Explicit malformed values still fail closed.
        const validitySeconds=Object.hasOwn(response,'expires_in')?response.expires_in:3600;
        if(!Number.isSafeInteger(validitySeconds)||validitySeconds<1||validitySeconds>86400)fail();
        transport.assertOperationComplete();
        const expiresAt=started+validitySeconds*1000,completed=options.now();
        if(!Number.isSafeInteger(completed)||completed<started||completed>=expiresAt)fail();
        const next=await this.seal({...old,canvasAccessToken:response.access_token,canvasRefreshToken:response.refresh_token??old.canvasRefreshToken,canvasExpiresAt:expiresAt},expectedGeneration+1);
        this.storage.transactionSync(()=>{
          if(JSON.stringify(this.read())!==JSON.stringify({...before,phase:'refreshing'}))fail();
          this.put(next);
        });await this.sync();
        return {receiptId:`CF_auth_generation_${next.generation}`};
      });
    });
  }
  /** Whole operation owns the journal intent, just like the synthetic auth bridge.
   * Callback must await all work and return verified evidence, never token data.
   * Caller validates plan/revision and includes provider readback before receipt. */
  async withCredential(journal:CompactConfiguredJournal,handle:CompactHandle,index:number,expectedGeneration:number,
    provider:'canvas'|'notion',now:()=>number,minValidityMs:number,use:(token:string)=>Promise<CompactReceipt>):Promise<CompactReceipt>{
    return this.serial(async()=>{
      if(!['canvas','notion'].includes(provider)||typeof now!=='function'||!Number.isSafeInteger(minValidityMs)||minValidityMs<1||minValidityMs>300000)fail();
      await this.assertJournal(journal,handle);
      const r=this.read();if(r.phase!=='ready'||r.generation!==expectedGeneration)fail();
      const c=await this.open(r);
      const checkValidity=()=>{const time=now();if(!Number.isSafeInteger(time)||time<0||provider==='canvas'&&c.canvasExpiresAt-time<minValidityMs)fail();};
      checkValidity();
      return journal.execute(handle,index,async operation=>{
        if(operation.kind!=='write'||JSON.stringify(this.read())!==JSON.stringify(r))fail();
        checkValidity();
        return use(provider==='canvas'?c.canvasAccessToken:c.notionAccessToken);
      });
    });
  }
}
