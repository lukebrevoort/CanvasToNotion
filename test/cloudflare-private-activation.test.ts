import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import activationBridge from '../src/cloudflare/private-activation-bridge.js';

test('identity probe bridge bounds empty chunks and does not wait on hostile cancellation',async()=>{
 let calls=0,pulls=0;
 const env={PRIVATE_ACTIVATION:{fetch:async()=>{calls++;return new Response('forwarded');}}};
 const stream=new ReadableStream<Uint8Array>({pull(controller){pulls++;controller.enqueue(new Uint8Array());},cancel(){return new Promise(()=>{});}});
 const request=new Request('http://127.0.0.1/identity-probe',{method:'POST',headers:{'Content-Type':'application/json'},body:stream,duplex:'half'} as RequestInit);
 let timer:ReturnType<typeof setTimeout>;
 try{
  const response=await Promise.race([activationBridge.fetch(request,env),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('body refusal hung')),1000);})]);
  assert.equal(response.status,404);assert.equal(calls,0);assert.ok(pulls<=266);
 }finally{clearTimeout(timer!);}
});

test('activation bridge requires actual empty-body EOF before forwarding',async()=>{
 let calls=0;const env={PRIVATE_ACTIVATION:{fetch:async()=>{calls++;return new Response('forwarded');}}};
 const body=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array());controller.enqueue(new TextEncoder().encode('unexpected'));controller.close();}});
 const request=new Request('http://127.0.0.1/activate',{method:'POST',body,duplex:'half'} as RequestInit);
 assert.equal((await activationBridge.fetch(request,env)).status,404);assert.equal(calls,0);
 const empty=new Request('http://127.0.0.1/activate',{method:'POST',body:new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array());controller.close();}}),duplex:'half'} as RequestInit);
 assert.equal((await activationBridge.fetch(empty,env)).status,200);assert.equal(calls,1);
});

test('private activation workerd refuses public access, bad authority and replay after a claimed failure',async()=>{
 const config={deploymentId:'activation-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444'};
 const profile=await createRuntimeProfile(config),capability='a'.repeat(64);
 const manifest={version:1,accountId:'b'.repeat(32),objectName:'pinned',objectId:'0'.repeat(64),profileFingerprint:profile.fingerprint,snapshotDigest:'c'.repeat(64),nonce:'d'.repeat(64),issuedAt:Date.now()-1000,expiresAt:Date.now()+600000,cutoverReference:'CF_local_test'};
 const bundle=await build({stdin:{contents:`
 import BaseWorker,{ConfiguredCanvasSyncObject as Base,PrivateActivation} from './src/cloudflare/private-activation-worker.ts';
 export {PrivateActivation};export default BaseWorker;
 export class ConfiguredCanvasSyncObject extends Base {
  constructor(ctx,env){super(ctx,env);this.testStorage=ctx.storage;this.testEnv=env;}
  async fetch(request){
   if(new URL(request.url).pathname==='/inspect-test-only')return Response.json({claim:await this.testStorage.get('private-activation-claim-v1')??null,alarm:await this.testStorage.getAlarm()});
   if(new URL(request.url).pathname==='/seed-complete-test-only'){await this.testStorage.put('private-provisioning-claim-v1',{phase:'complete',digest:JSON.parse(this.testEnv.ACTIVATION_MANIFEST).snapshotDigest});return new Response('ok');}
   return super.fetch(request);
  }
 }`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers']});
 const bindings={SYNC_ENABLED:'true',SYNC_PROFILE:JSON.stringify(config),SYNC_ACCOUNT_ID:manifest.accountId,ACTIVATION_CAPABILITY:capability,ACTIVATION_MANIFEST:JSON.stringify(manifest)};
 let outbound=0;
 const options=()=>({host:'127.0.0.1',port:0,workers:[{name:'bridge',modules:true,script:`export default {fetch(r,e){
  if(new URL(r.url).pathname==='/oversized-probe-test-only'){
   const body=new ReadableStream({start(c){c.enqueue(new Uint8Array(257));},cancel(){return new Promise(()=>{});}});
   return e.ACTIVATE.fetch(new Request('http://private/identity-probe',{method:'POST',headers:r.headers,body}));
  }
  return e.ACTIVATE.fetch(r);
 }}`,compatibilityDate:'2026-07-01',serviceBindings:{ACTIVATE:{name:'target',entrypoint:'PrivateActivation'}}},{name:'target',modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-07-01',bindings,durableObjects:{SYNC_OBJECT:{className:'ConfiguredCanvasSyncObject',useSQLite:true}},outboundService:()=>{outbound++;throw Error('No live calls');}}]});
 const mf=new Miniflare(options());try{
  let ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');manifest.objectId=ns.idFromName('pinned').toString();bindings.ACTIVATION_MANIFEST=JSON.stringify(manifest);await mf.setOptions(options());
  const request=(headers:Record<string,string>={Authorization:`Bearer ${capability}`})=>({method:'POST',headers});
  const inspect=async(name='pinned')=>{ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');return await(await ns.get(ns.idFromName(name)).fetch('http://private/inspect-test-only')).json() as any;};
  let refusalTimer:ReturnType<typeof setTimeout>;
  try{
   const response=await Promise.race([mf.dispatchFetch('http://private/oversized-probe-test-only',{method:'POST',headers:{Authorization:`Bearer ${capability}`,'Content-Type':'application/json'}}),new Promise<never>((_,reject)=>{refusalTimer=setTimeout(()=>reject(Error('cloned body refusal hung')),1500);})]);
   assert.equal(response.status,409);assert.equal(outbound,0);assert.deepEqual(await inspect(),{claim:null,alarm:null});
  }finally{clearTimeout(refusalTimer!);}
  assert.equal((await(await mf.getWorker('target')).fetch('http://private/activate',{method:'POST',headers:{Authorization:`Bearer ${capability}`}})).status,404);
  assert.equal((await mf.dispatchFetch('http://private/activate',request({Authorization:'Bearer wrong'}))).status,409);
  assert.equal((await mf.dispatchFetch('http://private/activate',request({Authorization:`Bearer ${capability}`,Origin:'https://example.com'}))).status,409);
  assert.equal((await mf.dispatchFetch('http://private/activate',{method:'POST',headers:{Authorization:`Bearer ${capability}`},body:'unexpected'})).status,409);
  assert.deepEqual(await inspect(),{claim:null,alarm:null});
  assert.equal((await ns.get(ns.idFromName('other')).fetch('http://private/activate',{method:'POST',headers:{Authorization:`Bearer ${capability}`}})).status,409);assert.deepEqual(await inspect('other'),{claim:null,alarm:null});
  bindings.ACTIVATION_MANIFEST=JSON.stringify({...manifest,expiresAt:Date.now()-1});await mf.setOptions(options());
  assert.equal((await mf.dispatchFetch('http://private/activate',request())).status,409);assert.deepEqual(await inspect(),{claim:null,alarm:null});
  bindings.ACTIVATION_MANIFEST=JSON.stringify(manifest);await mf.setOptions(options());
  assert.equal((await mf.dispatchFetch('http://private/activate',request())).status,409);assert.deepEqual(await inspect(),{claim:null,alarm:null});
  await ns.get(ns.idFromName('pinned')).fetch('http://private/seed-complete-test-only');
  // Missing provisioned runtime fails after the durable one-use claim, never arms.
  assert.equal((await mf.dispatchFetch('http://private/activate',request())).status,409);
  const claimed=await inspect();assert.equal(claimed.claim.phase,'claimed');assert.equal(claimed.claim.digest,manifest.snapshotDigest);assert.equal(claimed.alarm,null);
  await mf.setOptions(options());assert.equal((await mf.dispatchFetch('http://private/activate',request())).status,409);assert.deepEqual(await inspect(),claimed);assert.equal(outbound,0);
 }finally{await mf.dispose();}
});
