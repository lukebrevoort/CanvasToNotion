/** Local-only configured alarm fixture. No external calls or credentials. */
import {ConfiguredWakeDriver,deliverConfiguredAlarm} from '../../src/cloudflare/dummy-wake.js';
import {createRuntimeProfile} from '../../src/cloudflare/runtime-profile.js';
import type {DurableSqlStorage} from '../../src/cloudflare/sqlite-storage.js';
const config={deploymentId:'wake-fixture',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444'};
export class ConfiguredWakeFixture{
  constructor(private state:{storage:DurableSqlStorage&{setAlarm(t:number):Promise<void>;getAlarm():Promise<number|null>;deleteAlarm():Promise<void>}}){}
  private async driver(){return new ConfiguredWakeDriver(this.state.storage,await createRuntimeProfile(config));}
  async alarm(){
    await deliverConfiguredAlarm(await this.driver(),this.state.storage,{now:()=>Date.now(),verify:async()=>{},step:async()=>({complete:true})});
  }
  async fetch(request:Request){
    const action=new URL(request.url).pathname,driver=await this.driver();
    if(action==='/initialize'){await driver.initialize(Date.now());await this.state.storage.setAlarm(Date.now()+50);}
    if(action==='/disarm')await this.state.storage.deleteAlarm();
    return Response.json({wake:await driver.inspect(),alarm:await this.state.storage.getAlarm()});
  }
}
export default {fetch(request:Request,env:{WAKE:{idFromName(name:string):unknown;get(id:unknown):{fetch(request:Request):Promise<Response>}}}){return env.WAKE.get(env.WAKE.idFromName('fixture')).fetch(request);}};
