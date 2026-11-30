/** TEMPORARY deployment module. PrivateProvisioning is service-binding only;
 * default HTTP is always 404. Replace with configured-worker.ts after readback.
 * Do not create routes, workers.dev, preview URLs, or scheduled triggers. */
import {WorkerEntrypoint} from 'cloudflare:workers';
import {createRuntimeProfile} from './runtime-profile.js';
import {PrivateProvisioner,provisionManifest,type ProvisionBindings,type ProvisionStorage} from './private-provisioning.js';
interface Env extends ProvisionBindings {
 SYNC_OBJECT:{idFromName(name:string):{toString():string};get(id:unknown):{fetch(request:Request):Promise<Response>}};
}
export class ConfiguredCanvasSyncObject {
 private provisioner:PrivateProvisioner;
 constructor(ctx:{id:{toString():string};storage:ProvisionStorage&{setAlarm(at:number):Promise<void>}},env:Env){
  this.provisioner=new PrivateProvisioner(ctx.storage,env,ctx.id.toString());
 }
 async fetch(request:Request){return this.provisioner.run(request);}
 async alarm():Promise<void>{/* Temporary provisioning module can never run sync. */}
}
export class PrivateProvisioning extends WorkerEntrypoint<Env>{
 async fetch(request:Request):Promise<Response>{try{
  if(new URL(request.url).pathname==='/resolve'){
   if(request.method!=='GET'||request.headers.has('Origin')||this.env.SYNC_ENABLED!=='false'||!this.env.PROVISION_CAPABILITY||!/^[a-f0-9]{64}$/.test(this.env.PROVISION_CAPABILITY)||request.headers.get('Authorization')!==`Bearer ${this.env.PROVISION_CAPABILITY}`||!this.env.PROVISION_OBJECT_NAME||!/^[-A-Za-z0-9_]{1,80}$/.test(this.env.PROVISION_OBJECT_NAME)||!this.env.SYNC_ACCOUNT_ID||!/^[a-f0-9]{32}$/.test(this.env.SYNC_ACCOUNT_ID)||!this.env.SYNC_PROFILE)throw Error();
   const profile=await createRuntimeProfile(JSON.parse(this.env.SYNC_PROFILE));
   // idFromName is pure resolution. Never get a stub or instantiate the object.
   return Response.json({accountId:this.env.SYNC_ACCOUNT_ID,objectName:this.env.PROVISION_OBJECT_NAME,objectId:this.env.SYNC_OBJECT.idFromName(this.env.PROVISION_OBJECT_NAME).toString(),profileFingerprint:profile.fingerprint});
  }
  const m=provisionManifest(this.env,Date.now());
  const path=new URL(request.url).pathname;
  if(!(request.method==='POST'&&path==='/provision'||request.method==='GET'&&path==='/status')||request.headers.get('Authorization')!==`Bearer ${this.env.PROVISION_CAPABILITY}`||request.headers.has('Origin'))throw Error();
  const id=this.env.SYNC_OBJECT.idFromName(m.objectName);if(id.toString()!==m.objectId)throw Error();
  return await this.env.SYNC_OBJECT.get(id).fetch(request);
 }catch{return Response.json({error:'Private provisioning refused; inspect cutover evidence'},{status:409});}}
}
export default {async fetch(){return new Response('Not found',{status:404});},async scheduled(){}};
