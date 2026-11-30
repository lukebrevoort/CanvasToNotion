/** Reviewed deployment candidate; NOT referenced by wrangler.dummy.jsonc.
 * No public routes, bootstrap, credential refresh endpoint, or scheduled writer.
 * State must be provisioned by the separately approved private cutover procedure.
 * Enabling a binding cannot turn an empty/uncertain object into ready work. */
import {createRuntimeProfile, type DeploymentConfiguration} from './runtime-profile.js';
import {ConfiguredCredentialOwner} from './configured-auth.js';
import {ConfiguredSyncRuntime} from './configured-runtime.js';
import type {DurableSqlStorage} from './sqlite-storage.js';
import {withFreshSchemaReadContext} from './schema-read-storage.js';
export interface Bindings {
  SYNC_ENABLED?:string;
  SYNC_PROFILE?:string;
  SYNC_ENVELOPE_KEY?:string;
  SYNC_KEY_VERSION?:string;
}
export class ConfiguredCanvasSyncObject {
  private owner?:Promise<ConfiguredSyncRuntime>;
  /** Trusted private reconciliation only, after an atomic audited transition.
   * This discards an in-memory failed latch; it never changes durable evidence. */
  protected discardReconciledRuntime():void{this.owner=undefined;}
  constructor(protected readonly ctx:{storage:DurableSqlStorage&{setAlarm(at:number):Promise<void>}},protected readonly env:Bindings){this.ctx=withFreshSchemaReadContext(ctx);}
  protected runtime(){return this.owner??=(async()=>{
    if(!this.env.SYNC_PROFILE||!this.env.SYNC_ENVELOPE_KEY||!this.env.SYNC_KEY_VERSION)throw Error('Configured sync provisioning incomplete');
    const profile=await createRuntimeProfile(JSON.parse(this.env.SYNC_PROFILE) as DeploymentConfiguration);
    if(!/^[A-Za-z0-9+/]{43}=$/.test(this.env.SYNC_ENVELOPE_KEY))throw Error('Invalid configured key');
    const bytes=Uint8Array.from(atob(this.env.SYNC_ENVELOPE_KEY),c=>c.charCodeAt(0));
    const key=await crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);bytes.fill(0);
    const auth=new ConfiguredCredentialOwner(this.ctx.storage,profile,key,this.env.SYNC_KEY_VERSION);
    return new ConfiguredSyncRuntime(this.ctx.storage,profile,{now:()=>new Date().toISOString(),randomUUID:()=>crypto.randomUUID()},auth,
      {fetch:globalThis.fetch.bind(globalThis),requestBudget:50,operationTimeoutMs:20000,timeoutMs:10000,maxResponseBytes:1048576},()=>Date.now());
  })();}
  async alarm():Promise<void>{if(this.env.SYNC_ENABLED!=='true')return;await(await this.runtime()).alarm(this.ctx.storage);}
  async fetch():Promise<Response>{return new Response('Not found',{status:404});}
}
export default {
  async fetch():Promise<Response>{return new Response('Not found',{status:404});},
  async scheduled():Promise<void>{/* No second scheduler or writer. */},
};
