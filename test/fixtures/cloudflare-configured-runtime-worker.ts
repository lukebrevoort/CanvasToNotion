/** Local workerd fixture. Fake credentials/provider; never deploy this module. */
import {configuredHttp} from './configured-http.js';
import {createRuntimeProfile} from '../../src/cloudflare/runtime-profile.js';
import {createDurableSqlDatabase} from '../../src/cloudflare/canonical-sql.js';
import {createStore} from '../../src/store/core.js';
import {exportCanonicalState,CanonicalStateImporter} from '../../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../../src/cloudflare/configured-runtime.js';
import type {DurableSqlStorage} from '../../src/cloudflare/sqlite-storage.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
export class ConfiguredRuntimeFixture {
 private now=Date.now();private runtime?:ConfiguredSyncRuntime;private alarms=0;
 constructor(private state:{storage:DurableSqlStorage&{setAlarm(n:number):Promise<void>;deleteAlarm():Promise<void>}}){}
 async alarm(){this.alarms++;this.now=Date.now();await this.runtime!.alarm(this.state.storage);}
 async fetch(request:Request){try{
  const action=new URL(request.url).pathname;
  if(action==='/initialize'){
   const storage=this.state.storage,profile=await createRuntimeProfile({deploymentId:'workerd-fixture',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)});
   const deps={now:()=>new Date(this.now).toISOString(),randomUUID:()=>crypto.randomUUID()},db=createDurableSqlDatabase(storage);createStore(db,deps);
   const exported=await exportCanonicalState(db,profile);await new CanonicalStateImporter(storage,profile).import(exported.document,exported.digest);
   const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']),auth=new ConfiguredCredentialOwner(storage,profile,key,'fixture-v1');
   await auth.initialize({canvasAccessToken:'fake-canvas',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:this.now+86400000,notionAccessToken:'fake-notion'});
   this.runtime=new ConfiguredSyncRuntime(storage,profile,deps,auth,{fetch:configuredHttp(profile,'changes').fetch,requestBudget:50,operationTimeoutMs:20000},()=>this.now);
   await this.runtime.initialize(exported.digest,'CF_fixture_containment');return Response.json({initialized:true});
  }
  if(action==='/arm')await this.state.storage.setAlarm(Date.now());
  if(action==='/advance'){await this.state.storage.deleteAlarm();this.now=(await this.runtime!.inspect()).wake!.dueAt;await this.runtime!.alarm({setAlarm:async()=>{}});}
  if(action==='/disarm')await this.state.storage.deleteAlarm();
  return Response.json({alarms:this.alarms,...await this.runtime!.inspect(),runs:this.state.storage.sql.exec('SELECT status FROM sync_runs ORDER BY id').toArray()});
 }catch(e){return Response.json({error:String(e)},{status:409});}}
}
export default {fetch(request:Request,env:{TEST:{idFromName(n:string):unknown;get(id:unknown):{fetch(r:Request):Promise<Response>}}}){return env.TEST.get(env.TEST.idFromName('configured-fixture')).fetch(request);}};
