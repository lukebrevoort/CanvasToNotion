import {CANVAS_USER_AGENT} from '../src/cloudflare/canvas-user-agent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';
import {prepareInitialIdentityRecoveryPlan} from '../src/cloudflare/initial-identity-recovery-plan.js';
import {executeInitialIdentityProbe,executeCorrectedInitialIdentityProbe,inspectCorrectedInitialIdentityProbe,inspectInitialIdentityProbe,type InitialIdentityProbeStorage} from '../src/cloudflare/initial-identity-probe.js';
async function fixture(){
 const f=await historicalFixture({initialize:true}),initialized=await exportCanonicalState(f.db,f.profile);
 f.kv.set('private-provisioning-claim-v1',{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'complete',initializedDigest:initialized.digest});
 f.kv.set('private-activation-claim-v1',{nonce:'c'.repeat(64),digest:f.snapshot.digest,phase:'claimed'});
 const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(f.storage,f.profile,key,'v1');
 const runtime=new ConfiguredSyncRuntime(f.storage,f.profile,{now:()=>new Date(f.now).toISOString(),randomUUID:()=>crypto.randomUUID()},auth,{fetch:async()=>{throw Error('original unknown');},requestBudget:50,operationTimeoutMs:20000},()=>f.now);
 await assert.rejects(runtime.alarm({setAlarm:async()=>{}}));
 let tail=Promise.resolve();
 const storage=Object.assign(f.storage,{transaction<T>(action:(txn:any)=>Promise<T>){const result=tail.then(()=>action(f.storage));tail=result.then(()=>{},()=>{});return result;}}) as InitialIdentityProbeStorage;
 const context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan,keyVersion:'v1'};
 const plan=await prepareInitialIdentityRecoveryPlan(storage,f.profile,context);
 return {...f,storage,context,auth,plan};
}
const dump=(f:any)=>JSON.stringify(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((t:any)=>[t.name,f.db.prepare(`SELECT * FROM ${t.name}`).all()]));
test('probe consumes durable claim, performs only fixed GET and preserves all SQL evidence across replay',async()=>{
 const f=await fixture();try{const before=dump(f);let calls=0;
 const options={now:()=>f.now,fetch:async(url:any,init:any)=>{calls++;assert.equal(String(url),f.profile.canvasOrigin+'/api/v1/users/self');assert.equal(init.method,'GET');assert.equal(new Headers(init.headers).get('user-agent'),'CanvasToNotion/2.0 (Cloudflare Worker)');assert.ok(await inspectInitialIdentityProbe(f.storage));return Response.json({id:123,name:'private name'});}};
 const result=await executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options);
 assert.equal(result.identityMatches,true);assert.equal(result.httpStatus,200);assert.equal(result.diagnostic.requestsUsed,1);assert.equal(dump(f),before);
 await assert.rejects(executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options));assert.equal(calls,1);
 const record=JSON.stringify(await inspectInitialIdentityProbe(f.storage));for(const secret of ['fake-canvas','fake-refresh','private name'])assert.equal(record.includes(secret),false);
 }finally{f.close();}
});
test('forged authority, stale plan and lost claim acknowledgment make no diagnostic request',async()=>{
 const f=await fixture();try{let calls=0;const options={now:()=>f.now,fetch:async()=>{calls++;return Response.json({id:123});}};
 await assert.rejects(f.auth.probeInitialCanvasIdentity({},options));
 await assert.rejects(executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,'0'.repeat(64),options));
 f.failSync();await assert.rejects(executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options));
 assert.equal(calls,0);assert.equal((await inspectInitialIdentityProbe(f.storage))?.phase,'claimed');
 await assert.rejects(executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options));
 }finally{f.close();}
});
test('wrong identity and transport failure record sanitized diagnostic without replay or old evidence mutation',async()=>{
 for(const mode of ['wrong','network']){const f=await fixture();try{const before=dump(f);let calls=0;
 const options={now:()=>f.now,fetch:async()=>{calls++;if(mode==='network')throw Error('fake-canvas SECRET');return Response.json({id:321,email:'SECRET'});}};
 const result=await executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options);
 assert.equal(result.identityMatches,false);assert.equal(result.httpStatus,mode==='network'?null:200);assert.equal(result.diagnostic.unresolved,true);assert.equal(dump(f),before);assert.equal(JSON.stringify(await inspectInitialIdentityProbe(f.storage)).includes('SECRET'),false);
 await assert.rejects(executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options));assert.equal(calls,1);
 }finally{f.close();}}
});
test('concurrent probe requests consume one claim; expired credential never refreshes or dispatches',async()=>{
 for(const expired of [false,true]){const f=await fixture();try{let calls=0;
 const options={now:()=>expired?f.now+86400001:f.now,fetch:async()=>{calls++;return Response.json({id:123});}};
 const results=await Promise.allSettled([1,2].map(()=>executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options)));
 assert.equal(calls,expired?0:1);assert.equal(results.filter(x=>x.status==='fulfilled').length,expired?0:1);
 assert.equal((await f.auth.inspect()).generation,0);
 assert.equal((await inspectInitialIdentityProbe(f.storage))?.phase,expired?'claimed':'recorded');
 }finally{f.close();}}
});
test('separate User-Agent correction consumes only exact completed403 predecessor and never overwrites it',async()=>{
 const f=await fixture();try{
  await executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,{now:()=>f.now,fetch:async()=>new Response('{}',{status:403})});
  const before=JSON.stringify(await inspectInitialIdentityProbe(f.storage)),sql=dump(f);let calls=0;
  const options={now:()=>f.now,fetch:async(_url:any,init:any)=>{calls++;assert.equal(new Headers(init.headers).get('User-Agent'),CANVAS_USER_AGENT);return Response.json({id:123});}};
  const results=await Promise.allSettled([1,2].map(()=>executeCorrectedInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options)));
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(calls,1);
  const corrected=await inspectCorrectedInitialIdentityProbe(f.storage);assert.equal(corrected?.requestPolicy,'canvas-user-agent-v1');assert.match(corrected!.predecessorDigest,/^[a-f0-9]{64}$/);assert.equal(corrected?.result?.identityMatches,true);
  assert.equal(JSON.stringify(await inspectInitialIdentityProbe(f.storage)),before);assert.equal(dump(f),sql);
  await assert.rejects(executeCorrectedInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,options));assert.equal(calls,1);
 }finally{f.close();}
});
test('correction refuses absent, unresolved, other status, active request and altered plan predecessors',async()=>{
 for(const variant of ['absent','claimed','transport','401','active','plan']){const f=await fixture();try{
  if(variant!=='absent'){
   await executeInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,{now:()=>f.now,fetch:async()=>{if(variant==='transport')throw Error('lost');return new Response('{}',{status:variant==='401'?401:403});}});
   const record=await inspectInitialIdentityProbe(f.storage);
   if(variant==='claimed')record!.phase='claimed';
   if(variant==='active')record!.result!.diagnostic.requestsActive=1;
   if(variant==='plan')record!.plan={...record!.plan,runId:999};
   f.kv.set('initial-identity-probe-v1',record);
  }
  let calls=0;await assert.rejects(executeCorrectedInitialIdentityProbe(f.storage,f.profile,f.context,f.auth,f.plan.planDigest,{now:()=>f.now,fetch:async()=>{calls++;return Response.json({id:123});}}));
  assert.equal(calls,0);assert.equal(await inspectCorrectedInitialIdentityProbe(f.storage),undefined);
 }finally{f.close();}}
});
