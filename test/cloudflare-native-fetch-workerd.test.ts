import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare, Response} from 'miniflare';

test('actual Worker native fetch dispatches bounded provider requests without a foreign receiver', async()=>{
 const built=await build({stdin:{resolveDir:process.cwd(),loader:'ts',contents:`
  import {createRuntimeProfile} from './src/cloudflare/runtime-profile.ts';
  import {createCanvasProvider} from './src/cloudflare/providers.ts';
  export default {async fetch(request){
   const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];
   const profile=await createRuntimeProfile({deploymentId:'native-fetch-test',canvasOrigin:'https://school.instructure.com',canvasUserId:1234,assignmentsDbId:ids[0],assignmentsDsId:ids[1],coursesDbId:ids[2],coursesDsId:ids[3]});
   const provider=createCanvasProvider(profile,{canvasAccessToken:'fake-canvas'},{fetch:new URL(request.url).pathname==='/bound'?globalThis.fetch.bind(globalThis):globalThis.fetch,requestBudget:1,operationTimeoutMs:5000});
   const result=await provider.self();provider.assertOperationComplete();
   return Response.json({id:result.id,diagnostic:provider.diagnostic()});
  }}
 `},bundle:true,platform:'browser',format:'esm',write:false});
 let calls=0;
 const mf=new Miniflare({modules:true,script:built.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,
  outboundService:request=>{
   calls++;
   assert.equal(request.url,'https://school.instructure.com/api/v1/users/self');
   assert.equal(request.headers.get('user-agent'),'CanvasToNotion/2.0 (Cloudflare Worker)');
   assert.equal(request.method,'GET');assert.equal(request.headers.get('authorization'),'Bearer fake-canvas');
   assert.equal(request.headers.get('cookie'),null);
   return Response.json({id:1234});
  }});
 try{
  for(const route of ['/unbound','/bound']){
   const response=await mf.dispatchFetch('http://local'+route);
   assert.equal(response.status,200);
   assert.deepEqual(await response.json(),{id:1234,diagnostic:{requestsUsed:1,requestsCompleted:1,requestsActive:0,unresolved:false,firstFailure:null}});
  }
  assert.equal(calls,2);
 }finally{await mf.dispose();}
});

test('workerd retries an exact Canvas assignment-groups GET once without leaking failure contents', async()=>{
 const built=await build({stdin:{resolveDir:process.cwd(),loader:'ts',contents:`
  import {createRuntimeProfile} from './src/cloudflare/runtime-profile.ts';
  import {createCanvasProvider} from './src/cloudflare/providers.ts';
  export default {async fetch(request){
    const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];
    const profile=await createRuntimeProfile({deploymentId:'get-retry-test',canvasOrigin:'https://school.instructure.com',canvasUserId:1234,assignmentsDbId:ids[0],assignmentsDsId:ids[1],coursesDbId:ids[2],coursesDsId:ids[3]});
    const scenario=new URL(request.url).pathname.slice(1);
    const provider=createCanvasProvider(profile,{canvasAccessToken:'fake-auth'},{fetch:globalThis.fetch,requestBudget:scenario==='budget'?1:50,operationTimeoutMs:5000,...(scenario==='disabled'?{}:{retryCanvasGet:true})});
    let ok=false;try { await provider.page({kind:'assignmentGroups',courseId:7});provider.assertOperationComplete();ok=true; } catch {}
    return Response.json({ok,diagnostic:provider.diagnostic(true)});
  }}
 `},bundle:true,platform:'browser',format:'esm',write:false});
 let calls=0,scenario='';
 const mf=new Miniflare({modules:true,script:built.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,
  outboundService:request=>{
   calls++;
   assert.equal(request.url,'https://school.instructure.com/api/v1/courses/7/assignment_groups?per_page=100');
   assert.equal(request.method,'GET');assert.equal(request.headers.get('authorization'),'Bearer fake-auth');assert.equal(request.headers.get('cookie'),null);
   if(scenario==='recover'&&calls===2)return Response.json([]);
   return new Response('private body',{status:scenario==='denied'?403:429,headers:{'Retry-After':scenario==='too-long'?'120':'0'}});
  }});
 try{
  for(const [name,expected,code] of [['recover',2,null],['exhausted',2,429],['denied',1,403],['budget',1,429],['too-long',1,429],['disabled',1,429]] as const){
   calls=0;scenario=name;
   const response=await mf.dispatchFetch('http://local/'+name);
   assert.equal(response.status,200);
   const text=await response.text(),result=JSON.parse(text);
   assert.equal(result.ok,code===null);assert.equal(result.diagnostic.requestsUsed,expected);assert.equal(result.diagnostic.requestsCompleted,expected);
   assert.equal(result.diagnostic.firstFailure?.httpStatus??null,code);assert.equal(calls,expected);assert.ok(!text.includes('fake-auth')&&!text.includes('private body'));
  }
 }finally{await mf.dispose();}
});
