/** Local test-only configured source: HTTP responses are synthetic fixtures. */
import {createStore} from '../../src/store/core.js';
import {ConfiguredCanonicalCycle} from '../../src/cloudflare/canonical-cycle.js';
import {createRuntimeProfile} from '../../src/cloudflare/runtime-profile.js';
import {createCanvasProvider} from '../../src/cloudflare/providers.js';
import {createDurableSqlDatabase} from '../../src/cloudflare/canonical-sql.js';
import type {DurableSqlStorage} from '../../src/cloudflare/sqlite-storage.js';
const config={deploymentId:'source-fixture',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444'};
export class ConfiguredSourceFixture {
 constructor(private state:{storage:DurableSqlStorage}){}
 async fetch(request:Request){
  try{
   const profile=await createRuntimeProfile(config),cycle=new ConfiguredCanonicalCycle(this.state.storage,{now:()=> '2026-11-04T00:00:00.000Z',randomUUID:()=>crypto.randomUUID()},profile);
   const action=new URL(request.url).pathname;
   if(action==='/initialize'){createStore(createDurableSqlDatabase(this.state.storage),{now:()=> '2026-11-04T00:00:00.000Z',randomUUID:()=>crypto.randomUUID()});await cycle.initialize({syntheticOnly:false,cycleId:'CF_source_fixture'});}
   if(action==='/step'){
    const before=(await cycle.inspect())!;
    const provider=createCanvasProvider(profile,{canvasAccessToken:'fake-only'},{requestBudget:1,operationTimeoutMs:1000,fetch:async url=>{
     const path=new URL(String(url)).pathname;
     return Response.json(path.endsWith('/users/self')?{id:123}:path.endsWith('/courses')?[{id:7,name:'Fixture course',time_zone:'UTC'}]:path.endsWith('/assignment_groups')?[]:[{id:42,course_id:7,name:'Fixture assignment',submission_types:[],submission:{assignment_id:42,user_id:123,workflow_state:'unsubmitted'}}]);
    }});
    await cycle.step(before,provider);provider.assertOperationComplete();
   }
   const db=createDurableSqlDatabase(this.state.storage);
   return Response.json({source:await cycle.inspect(),runs:db.prepare('SELECT * FROM sync_runs').all(),pending:db.prepare('SELECT * FROM pending_assignment_projections').all()});
  }catch{return Response.json({error:'fixture refused'},{status:409});}
 }
}
export default {fetch(request:Request,env:{SOURCE:{idFromName(name:string):unknown;get(id:unknown):{fetch(request:Request):Promise<Response>}}}){return env.SOURCE.get(env.SOURCE.idFromName('fixture')).fetch(request);}};
