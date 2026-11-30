import {prepareNewAssignmentReadRecoveryPlan,executeNewAssignmentReadRecovery} from '../../src/cloudflare/new-assignment-read-recovery.js';
/** TEST ONLY: arbitrary fixture setup must never be deployed. */
import {createRuntimeProfile} from '../../src/cloudflare/runtime-profile.js';
import {ConfiguredCredentialOwner} from '../../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../../src/cloudflare/configured-runtime.js';
export class Probe {
 constructor(private ctx:any,private env:any){}
 async fetch(request:Request){return this.ctx.blockConcurrencyWhile(async()=>{
  const path=new URL(request.url).pathname,storage=this.ctx.storage;
  try{
   if(path==='/setup'){
    const f=await request.json() as any;
    for(const table of f.tables){storage.sql.exec(table.sql);for(const row of table.rows){const keys=Object.keys(row);storage.sql.exec(`INSERT INTO ${table.name} (${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`,...keys.map(k=>row[k]));}}
    for(const [k,v] of Object.entries(f.kv))await storage.put(k,v);
    await storage.put('fixture',f.fixture);
   }
   const f=await storage.get('fixture'),profile=await createRuntimeProfile(f.config);
   const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
   const owner=new ConfiguredCredentialOwner(storage,profile,key,'v1');
   if(path==='/setup'){
    let now=f.now;
    const runtime=new ConfiguredSyncRuntime(storage,profile,{now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()},owner,{fetch:globalThis.fetch.bind(globalThis),requestBudget:50,operationTimeoutMs:20000},()=>now);
    for(let i=0;i<20;i++){const state=await runtime.inspect();now=state.wake!.dueAt;try{await runtime.alarm({setAlarm:async()=>{}});}catch{break;}}
    f.now=now;const state=JSON.parse(storage.sql.exec('SELECT document FROM configured_runtime_v1 WHERE slot=1').toArray()[0].document);f.context={...f.context,expectedRunId:state.source.runId,expectedRuntimeRevision:state.revision,expectedAssignmentId:state.entries.find((e:any)=>!e.outcome).row.canvas_id,expectedPendingRevision:state.entries.find((e:any)=>!e.outcome).pending.revision};await storage.put('fixture',f);
    return Response.json(await prepareNewAssignmentReadRecoveryPlan(storage,profile,f.context));
   }
   if(path==='/recover')return Response.json(await executeNewAssignmentReadRecovery(storage,profile,f.context,owner,{planDigest:request.headers.get('Plan')!,authorizationReference:'CF_fixture_recovery'},{fetch:globalThis.fetch.bind(globalThis),now:()=>f.now}));
   if(path==='/snapshot'){
    const tables=storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' ORDER BY name").toArray();
    return Response.json({tables:tables.map((t:any)=>({name:t.name,rows:storage.sql.exec(`SELECT * FROM ${t.name}`).toArray()})),provision:await storage.get('private-provisioning-claim-v1'),activation:await storage.get('private-activation-claim-v1'),alarm:await storage.getAlarm()});
   }
   if(path==='/resume'){
    const now=f.now+6000;
    const runtime=new ConfiguredSyncRuntime(storage,profile,{now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()},owner,{fetch:globalThis.fetch.bind(globalThis),requestBudget:50,operationTimeoutMs:20000},()=>now);
    await runtime.alarm({setAlarm:async()=>{}});return Response.json(await runtime.inspect());
   }
   return new Response('',{status:404});
  }catch{return new Response('Refused',{status:409});}
 });}
}
export default {fetch(){return new Response('',{status:404});}};
