/** Temporary private, expiring control deployment. Default HTTP is always 404.
 * A temporary cron invokes only the pinned existing object; remove it after the
 * one-use receipt and restore configured-worker.ts. No new resources or keys. */
import {ConfiguredCanvasSyncObject as SyncObject,type Bindings} from './configured-worker.js';
import {createRuntimeProfile} from './runtime-profile.js';
import {authorizeFailedSourceReadRetry,type SourceReadRecoveryStorage} from './source-read-recovery.js';
interface RecoveryEnv extends Bindings {
 SOURCE_RETRY_CONTROL?:string;
 SYNC_OBJECT:{idFromString(id:string):unknown;get(id:unknown):{fetch(r:Request):Promise<Response>}};
}
type Control={objectId:string;profileFingerprint:string;failedPlanDigest:string;authorizationReference:string;expiresAt:number};
function control(env:RecoveryEnv):Control{
 const c=JSON.parse(env.SOURCE_RETRY_CONTROL??'null');
 if(env.SYNC_ENABLED!=='true'||!c||!Number.isSafeInteger(c.expiresAt)||Date.now()>=c.expiresAt||c.expiresAt-Date.now()>3600000||
 ![c.objectId,c.profileFingerprint,c.failedPlanDigest].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x))||!/^CF_[A-Za-z0-9_.:-]{1,160}$/.test(c.authorizationReference))throw Error('Recovery control refused');
 return c;
}
type State={id:{toString():string};storage:SourceReadRecoveryStorage&{setAlarm(at:number):Promise<void>}};
export class ConfiguredCanvasSyncObject extends SyncObject{
 private tail:Promise<void>=Promise.resolve();
 constructor(private state:State,private bindings:RecoveryEnv){super(state,bindings);}
 private serial<T>(f:()=>Promise<T>):Promise<T>{const p=this.tail.then(f);this.tail=p.then(()=>undefined,()=>undefined);return p;}
 override alarm(){return this.serial(()=>super.alarm());}
 override fetch(request?:Request):Promise<Response>{return this.serial(async()=>{
  let checkpoint='authorization',authorizedStorage:State['storage']|undefined;
  const report=async(status:string)=>{
   if(!authorizedStorage)return;
   const document=JSON.stringify({status,checkpoint,at:Date.now(),alarm:await authorizedStorage.getAlarm()});
   authorizedStorage.sql.exec('CREATE TABLE IF NOT EXISTS source_retry_control_status_v1 (slot INTEGER PRIMARY KEY CHECK(slot=1), document TEXT NOT NULL)');
   authorizedStorage.sql.exec('INSERT INTO source_retry_control_status_v1 VALUES (1,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document',document);
   await authorizedStorage.sync();
  };
  try{
   if(!request||request.method!=='POST'||new URL(request.url).pathname!=='/authorize-failed-source')throw Error('Refused');
   const c=control(this.bindings),storage=this.state.storage;
   if(this.state.id.toString()!==c.objectId)throw Error('Wrong object');
   const profile=await createRuntimeProfile(JSON.parse(this.bindings.SYNC_PROFILE!));
   if(profile.fingerprint!==c.profileFingerprint)throw Error('Wrong profile');
   authorizedStorage=storage;checkpoint='retained-receipt';
   const read=(table:string)=>JSON.parse(storage.sql.exec<{document:string}>(`SELECT document FROM ${table} WHERE slot=1`).toArray()[0]!.document);
   const exists=storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='source_failed_read_retry_v1'").toArray().length;
   if(exists){
    const receipt=storage.sql.exec<{document:string}>('SELECT document FROM source_failed_read_retry_v1 WHERE plan_digest=?',c.failedPlanDigest).toArray()[0];
    if(receipt){
     const audit=JSON.parse(receipt.document);if(audit.authorizationReference!==c.authorizationReference)throw Error('Wrong receipt');
     const prior=JSON.parse(audit.current.runtime),wake=read('configured_wake_v1');
     // Only repair the exact commit-to-arm gap. Advanced or blocked work is not replayed.
     if(wake.revision===prior.revision+1&&wake.phase==='ready')await storage.setAlarm(Math.max(Date.now(),wake.dueAt));
     await report('already-authorized');
     return Response.json({status:'already-authorized'});
    }
   }
   const runtime=read('configured_runtime_v1'),imported=read('canonical_import_v1');
   checkpoint='failed-read-proof';
   const result=await authorizeFailedSourceReadRetry(storage,profile,{objectId:c.objectId,snapshotDigest:imported.digest,cutoverReference:runtime.cutoverReference,historicalDisposition:runtime.historicalDisposition,keyVersion:this.bindings.SYNC_KEY_VERSION!},
    {failedPlanDigest:c.failedPlanDigest,authorizationReference:c.authorizationReference,now:Date.now()});
   checkpoint='arm-successor';this.discardReconciledRuntime();await storage.setAlarm(result.dueAt);await report('authorized');
   return Response.json({status:'authorized',...result});
  }catch{await report('refused');return new Response('Recovery refused',{status:409});}
 });}
}
export default {
 async fetch(){return new Response('Not found',{status:404});},
 async scheduled(_event:unknown,env:RecoveryEnv){const c=control(env);const response=await env.SYNC_OBJECT.get(env.SYNC_OBJECT.idFromString(c.objectId)).fetch(new Request('https://private.invalid/authorize-failed-source',{method:'POST'}));if(!response.ok)throw Error('Recovery refused');},
};
