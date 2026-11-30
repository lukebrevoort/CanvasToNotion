import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import bridge from '../src/cloudflare/private-activation-bridge.js';
const paths=['/course-read-recovery-plan','/recover-course-read','/resume-course-read','/new-assignment-read-recovery-plan','/recover-new-assignment-read','/resume-new-assignment-read'];
const body=(path:string)=>JSON.stringify(path.startsWith('/resume-')?{auditDigest:'b'.repeat(64),planDigest:'a'.repeat(64)}:{planDigest:'a'.repeat(64)});
test('course and assignment private bridge requires loopback, exact methods and bounded JSON bodies',async()=>{
 let calls=0;const env={PRIVATE_ACTIVATION:{fetch:async(r:Request)=>{calls++;assert.ok(paths.includes(new URL(r.url).pathname));return new Response('forwarded');}}};
 for(const path of paths){
  const init=path.endsWith('-recovery-plan')?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:body(path)};
  assert.equal((await bridge.fetch(new Request('http://127.0.0.1'+path,init),env)).status,200);
  const count=calls;
  for(const host of ['http://example.com','https://127.0.0.1'])assert.equal((await bridge.fetch(new Request(host+path,init),env)).status,404);
  assert.equal((await bridge.fetch(new Request('http://127.0.0.1'+path,{...init,headers:{'Content-Type':'application/json',Origin:'https://example.com'}}),env)).status,404);
  assert.equal((await bridge.fetch(new Request('http://127.0.0.1'+path,{method:'PUT'}),env)).status,404);assert.equal(calls,count);
 }
 for(const path of paths.filter(p=>!p.endsWith('-recovery-plan'))){
  const count=calls;assert.equal((await bridge.fetch(new Request('http://127.0.0.1'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:'x'.repeat(257)}),env)).status,404);assert.equal(calls,count);
 }
});
test('course and assignment private service rejects invalid authority and inputs without provider calls, stored claims or alarm',async()=>{
 const config={deploymentId:'course-private-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444'};
 const profile=await createRuntimeProfile(config),cap='a'.repeat(64);
 const manifest={version:1,accountId:'b'.repeat(32),objectName:'pinned',objectId:'0'.repeat(64),profileFingerprint:profile.fingerprint,snapshotDigest:'c'.repeat(64),nonce:'d'.repeat(64),issuedAt:Date.now()-1000,expiresAt:Date.now()+600000,cutoverReference:'CF_route_test'};
 const built=await build({stdin:{contents:`import BaseWorker,{ConfiguredCanvasSyncObject as Base,PrivateActivation} from './src/cloudflare/private-activation-worker.ts';export{PrivateActivation};export default BaseWorker;export class ConfiguredCanvasSyncObject extends Base{constructor(ctx,env){super(ctx,env);this.s=ctx.storage;}async fetch(r){if(new URL(r.url).pathname==='/inspect-test-only')return Response.json({keys:[...await this.s.list()],tables:this.s.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%'").toArray(),alarm:await this.s.getAlarm()});return super.fetch(r);}}`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers']});
 const bindings={SYNC_ENABLED:'true',SYNC_PROFILE:JSON.stringify(config),SYNC_ACCOUNT_ID:manifest.accountId,ACTIVATION_CAPABILITY:cap,ACTIVATION_MANIFEST:JSON.stringify(manifest)};
 let outbound=0;const options=()=>({host:'127.0.0.1',port:0,workers:[{name:'bridge',modules:true,script:'export default{fetch(r,e){return e.PRIVATE.fetch(r)}}',compatibilityDate:'2026-07-01',serviceBindings:{PRIVATE:{name:'target',entrypoint:'PrivateActivation'}}},{name:'target',modules:true,script:built.outputFiles[0]!.text,compatibilityDate:'2026-07-01',bindings,durableObjects:{SYNC_OBJECT:{className:'ConfiguredCanvasSyncObject',useSQLite:true}},outboundService:()=>{outbound++;throw Error('Forbidden provider');}}]});
 const mf=new Miniflare(options());try{
  let ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');manifest.objectId=ns.idFromName('pinned').toString();bindings.ACTIVATION_MANIFEST=JSON.stringify(manifest);await mf.setOptions(options());
  const inspect=async()=>{ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');return(await ns.get(ns.idFromName('pinned')).fetch('http://private/inspect-test-only')).json();};
  const initial=await inspect();
  for(const path of paths){
   const init=path.endsWith('-recovery-plan')?{headers:{Authorization:`Bearer ${cap}`}}:{method:'POST',headers:{Authorization:`Bearer ${cap}`,'Content-Type':'application/json'},body:body(path)};
   assert.equal((await(await mf.getWorker('target')).fetch('http://public'+path,init)).status,404);
   for(const extra of [{Authorization:'Bearer wrong'},{Origin:'https://example.com'}])assert.equal((await mf.dispatchFetch('http://private'+path,{...init,headers:{...init.headers,...extra}})).status,409);
   assert.equal((await mf.dispatchFetch('http://private'+path,init)).status,409,'missing canonical evidence must not become recovery authority');
   if(!path.endsWith('-recovery-plan'))for(const value of [{planDigest:'invalid'},{planDigest:'a'.repeat(64),unexpected:true},{}])assert.equal((await mf.dispatchFetch('http://private'+path,{...init,body:JSON.stringify(value)})).status,409);
   assert.deepEqual(await inspect(),initial);
  }
  for(const changed of [{expiresAt:Date.now()-1},{objectId:'9'.repeat(64)},{profileFingerprint:'9'.repeat(64)}]){
   bindings.ACTIVATION_MANIFEST=JSON.stringify({...manifest,...changed});await mf.setOptions(options());assert.equal((await mf.dispatchFetch('http://private/course-read-recovery-plan',{headers:{Authorization:`Bearer ${cap}`}})).status,409);
  }
  assert.equal(outbound,0);assert.deepEqual(await inspect(),initial);
 }finally{await mf.dispose();}
});
