import {reconcileInitialIdentity} from '../../src/cloudflare/initial-identity-reconciliation.js';
/** TEST ONLY: arbitrary fixture setup must never be deployed. */
import {createRuntimeProfile} from '../../src/cloudflare/runtime-profile.js';
import {ConfiguredCredentialOwner} from '../../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../../src/cloudflare/configured-runtime.js';
import {prepareInitialIdentityRecoveryPlan} from '../../src/cloudflare/initial-identity-recovery-plan.js';
import {executeInitialIdentityProbe,executeCorrectedInitialIdentityProbe,inspectCorrectedInitialIdentityProbe,inspectInitialIdentityProbe} from '../../src/cloudflare/initial-identity-probe.js';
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
    const runtime=new ConfiguredSyncRuntime(storage,profile,{now:()=>new Date(f.now).toISOString(),randomUUID:()=>crypto.randomUUID()},owner,{fetch:async()=>{throw Error('test original uncertainty');},requestBudget:50,operationTimeoutMs:20000},()=>f.now);
    try{await runtime.alarm({setAlarm:async()=>{}});}catch{}
    return Response.json(await prepareInitialIdentityRecoveryPlan(storage,profile,f.context));
   }
   if(path==='/snapshot'){
    const tables=storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' ORDER BY name").toArray();
    return Response.json({tables:tables.map((t:any)=>({name:t.name,rows:storage.sql.exec(`SELECT * FROM ${t.name}`).toArray()})),provision:await storage.get('private-provisioning-claim-v1'),activation:await storage.get('private-activation-claim-v1'),alarm:await storage.getAlarm()});
   }
   if(path==='/probe')return Response.json(await executeInitialIdentityProbe(storage,profile,f.context,owner,request.headers.get('Plan')!,{fetch:globalThis.fetch.bind(globalThis),now:()=>f.now}));
   if(path==='/corrected')return Response.json(await executeCorrectedInitialIdentityProbe(storage,profile,f.context,owner,request.headers.get('Plan')!,{fetch:globalThis.fetch.bind(globalThis),now:()=>f.now}));
   if(path==='/reconcile'){
    const corrected=await inspectCorrectedInitialIdentityProbe(storage);
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(corrected)))),b=>b.toString(16).padStart(2,'0')).join('');
    return Response.json(await reconcileInitialIdentity(storage,profile,f.context,{planDigest:request.headers.get('Plan')!,correctiveProbeDigest:digest,authorizationReference:'CF_fixture_reconcile',now:f.now}));
   }
   if(path==='/resume'){
    const now=f.now+6000;
    const runtime=new ConfiguredSyncRuntime(storage,profile,{now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()},owner,{fetch:globalThis.fetch.bind(globalThis),requestBudget:50,operationTimeoutMs:20000},()=>now);
    await runtime.alarm({setAlarm:async()=>{}});return Response.json(await runtime.inspect());
   }
   if(path==='/result')return Response.json(await inspectInitialIdentityProbe(storage));
   return new Response('',{status:404});
  }catch{return new Response('Refused',{status:409});}
 });}
}
export default {fetch(){return new Response('',{status:404});}};
