import {recordSourceFailure} from '../src/cloudflare/source-failure-ledger.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {createStore} from '../src/store/core.js';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {createCanvasProvider} from '../src/cloudflare/providers.js';
import {ConfiguredCanonicalCycle,SyntheticCanonicalCycle} from '../src/cloudflare/canonical-cycle.js';
import {createCanvasPageState,createConfiguredCanvasPageState,readConfiguredCanvasPage,validateCanvasPageState,validateConfiguredCanvasPageState} from '../src/cloudflare/canvas-pages.js';
import type {DurableSqlStorage} from '../src/cloudflare/sqlite-storage.js';
const config={deploymentId:'source',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444'};
const deps={now:()=> '2026-11-04T00:00:00.000Z',randomUUID:()=>crypto.randomUUID()};
async function fixture(){const db=new Database(':memory:');const store=createStore(db,deps);const storage:DurableSqlStorage={sql:{exec(q,...v){if(q.startsWith('\n  CREATE')){db.exec(q);return {toArray:()=>[]};}const s=db.prepare(q),r=s.reader?s.all(...v):(s.run(...v),[]);return {toArray:()=>r as any};}},transactionSync:f=>db.transaction(f)(),sync:async()=>{}};return {db,store,storage,profile:await createRuntimeProfile(config)};}
test('configured source traverses authenticated real-origin pages and canonical observations across reconstruction without publishing success',async()=>{
  const f=await fixture();try{
    const previous=f.store.startSyncRun();f.store.finishSyncRun(previous,'ok',{});
    let cycle=new ConfiguredCanonicalCycle(f.storage,deps,f.profile),state=await cycle.initialize({syntheticOnly:false,cycleId:'CF_cycle_1'});let calls=0;
    const fetch:typeof globalThis.fetch=async(url,init)=>{
      calls++;assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fake-canvas');assert.equal(init?.method,'GET');const u=new URL(String(url));assert.equal(u.origin,config.canvasOrigin);
      if(u.pathname.endsWith('/users/self'))return Response.json({id:123,sis_user_id:'student-123',integration_id:'external-id'});
      if(u.pathname.endsWith('/courses'))return Response.json([{id:7,name:'Actual-shaped course',course_code:'CS 101',time_zone:'America/New_York'}]);
      if(u.pathname.endsWith('/assignment_groups'))return Response.json([{id:8,name:'Projects',group_weight:40}]);
      assert.equal(u.searchParams.get('updated_since'),deps.now());
      return Response.json([{id:42,course_id:7,name:'Actual-shaped assignment',assignment_group_id:8,description:'<p>Example</p>',due_at:'2026-11-05T04:59:00Z',submission_types:['online_text_entry'],submission:{assignment_id:42,user_id:123,workflow_state:'submitted',score:null,grade:null}}]);
    };
    let steps=0;
    while(state.phase!=='source_complete'){
      const provider=createCanvasProvider(f.profile,{canvasAccessToken:'fake-canvas'},{fetch,requestBudget:1,operationTimeoutMs:1000});
      state=await cycle.step({cycleId:state.cycleId,revision:state.revision},provider);provider.assertOperationComplete();
      cycle=new ConfiguredCanonicalCycle(f.storage,deps,f.profile);assert.deepEqual(await cycle.inspect(),state);assert.ok(++steps<12);
    }
    assert.equal(calls,4);assert.equal(state.assignmentsSeen,1);assert.equal(state.since,deps.now());
    assert.equal(f.store.getAssignment(42)?.name,'Actual-shaped assignment');assert.equal(f.store.getAssignment(42)?.group_weight,0.4);
    assert.equal(f.store.pendingProjectionsForCourse(7).length,1);assert.equal((f.db.prepare('SELECT status FROM sync_runs WHERE id=?').get(state.runId) as any).status,'running');
    await assert.rejects(new SyntheticCanonicalCycle(f.storage,deps).inspect());
    const other=await createRuntimeProfile({...config,canvasUserId:124});await assert.rejects(new ConfiguredCanonicalCycle(f.storage,deps,other).inspect());
  }finally{f.db.close();}
});
test('configured source will not begin over an unresolved imported run or accept a different Canvas identity',async()=>{
  const f=await fixture();try{f.store.startSyncRun();await assert.rejects(new ConfiguredCanonicalCycle(f.storage,deps,f.profile).initialize({syntheticOnly:false,cycleId:'CF_cycle'}));assert.equal(f.db.prepare('SELECT * FROM sync_runs').all().length,1);}finally{f.db.close();}
  const g=await fixture();try{const cycle=new ConfiguredCanonicalCycle(g.storage,deps,g.profile),state=await cycle.initialize({syntheticOnly:false,cycleId:'CF_cycle'});const provider=createCanvasProvider(g.profile,{canvasAccessToken:'fake'},{requestBudget:1,operationTimeoutMs:1000,fetch:async()=>Response.json({id:999})});await assert.rejects(cycle.step(state,provider));assert.equal((await cycle.inspect())?.status,'reading');assert.equal(g.store.listActiveCourses().length,0);}finally{g.db.close();}
});
test('configured pagination keeps origin/filter scope and cannot reuse synthetic or foreign-profile checkpoints',async()=>{
  const profile=await createRuntimeProfile(config),state=createConfiguredCanvasPageState(profile,{endpoint:{kind:'courses'},maxPages:3,maxItems:100});
  assert.throws(()=>validateCanvasPageState(state));
  assert.throws(()=>validateConfiguredCanvasPageState(profile,createCanvasPageState({syntheticOnly:true,endpoint:{kind:'courses'},maxPages:3,maxItems:100})));
  const provider=createCanvasProvider(profile,{canvasAccessToken:'fake'},{requestBudget:2,operationTimeoutMs:1000,fetch:async()=>Response.json([{id:7,name:'Course'}],{headers:{Link:`<https://evil.example/api/v1/courses?page=2>; rel="next"`}})});
  await assert.rejects(readConfiguredCanvasPage(profile,state,provider));
  assert.equal(state.pagesRead,0);assert.throws(()=>provider.assertOperationComplete());
});

test('configured source runs inside workerd and preserves exact checkpoint and pending revision across restart',async()=>{
  const {build}=await import('esbuild'),{Miniflare}=await import('miniflare');
  const fs=await import('node:fs/promises'),path=await import('node:path'),os=await import('node:os');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'configured-source-'));
  const bundle=await build({entryPoints:['test/fixtures/cloudflare-configured-source-worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2023'});
  let outbound=0;
  const start=()=>new Miniflare({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,outboundService:()=>{outbound++;throw Error('No outbound');},durableObjects:{SOURCE:{className:'ConfiguredSourceFixture',useSQLite:true}},durableObjectsPersist:directory});
  let mf=start();
  const call=async(action:string)=>{const r=await mf.dispatchFetch(`http://localhost/${action}`);assert.equal(r.status,200,await r.clone().text());return await r.json() as any;};
  try{
    let state=await call('initialize');let steps=0;
    while(state.source.phase!=='source_complete'){
      state=await call('step');await mf.dispose();mf=start();assert.deepEqual(await call('inspect'),state);assert.ok(++steps<12);
    }
    assert.equal(state.source.syntheticOnly,false);assert.equal(state.pending.length,1);assert.equal(state.runs[0].status,'running');assert.equal(outbound,0);
  }finally{await mf.dispose();await fs.rm(directory,{recursive:true,force:true});}
});

test('configured embedded submissions cannot use another student identity',async()=>{
 const profile=await createRuntimeProfile(config),state=createConfiguredCanvasPageState(profile,{endpoint:{kind:'assignments',courseId:7},maxPages:3,maxItems:100});
 for(const user_id of [999,undefined]){
  const provider=createCanvasProvider(profile,{canvasAccessToken:'fake'},{requestBudget:1,operationTimeoutMs:1000,fetch:async()=>Response.json([{id:42,course_id:7,name:'Assignment',submission:{assignment_id:42,user_id,workflow_state:'graded',score:99}}])});
  await assert.rejects(readConfiguredCanvasPage(profile,state,provider));assert.throws(()=>provider.assertOperationComplete());assert.equal(state.itemsRead,0);
 }
});
test('malformed or foreign dedicated submissions leave read unresolved and cannot create a canonical observation',async()=>{
 for(const submission of [null,{assignment_id:42,user_id:999},{assignment_id:43,user_id:123},{assignment_id:42}]){
  const f=await fixture();try{
   const cycle=new ConfiguredCanonicalCycle(f.storage,deps,f.profile);let state=await cycle.initialize({syntheticOnly:false,cycleId:'CF_fallback'});
   const fetch:typeof globalThis.fetch=async url=>{
    const p=new URL(String(url)).pathname;
    return Response.json(p.endsWith('/users/self')?{id:123,sis_user_id:'external-student'}:p.endsWith('/courses')?[{id:7,name:'Course'}]:p.endsWith('/assignment_groups')?[]:p.includes('/submissions/')?submission:[{id:42,course_id:7,name:'Assignment'}]);
   };
   while(state.phase!=='submission')state=await cycle.step(state,createCanvasProvider(f.profile,{canvasAccessToken:'fake'},{requestBudget:1,operationTimeoutMs:1000,fetch}));
   const before=f.db.prepare('SELECT * FROM assignments').all();
   const provider=createCanvasProvider(f.profile,{canvasAccessToken:'fake'},{requestBudget:1,operationTimeoutMs:1000,fetch});
   await assert.rejects(cycle.step(state,provider));assert.equal((await cycle.inspect())?.status,'reading');assert.deepEqual(f.db.prepare('SELECT * FROM assignments').all(),before);assert.equal(f.store.pendingProjectionsForCourse(7).length,0);assert.throws(()=>provider.assertOperationComplete());
  }finally{f.db.close();}
 }
});

test('configured source preserves nullable excused through page staging, restart and canonical observation',async()=>{
 for(const excused of [null,false,true]){
  const f=await fixture();try{
   let cycle=new ConfiguredCanonicalCycle(f.storage,deps,f.profile),state=await cycle.initialize({syntheticOnly:false,cycleId:'CF_nullable_excused'});
   let calls=0;
   const fetch:typeof globalThis.fetch=async url=>{
    calls++;const path=new URL(String(url)).pathname;
    return Response.json(path.endsWith('/users/self')?{id:123}:path.endsWith('/courses')?[{id:7,name:'Synthetic course'}]:path.endsWith('/assignment_groups')?[]:[{id:42,course_id:7,name:'Synthetic assignment',submission:{assignment_id:42,user_id:123,workflow_state:'unsubmitted',late:false,missing:false,excused}}]);
   };
   for(let step=0;state.phase!=='observations';step++){
    assert.ok(step<8);state=await cycle.step(state,createCanvasProvider(f.profile,{canvasAccessToken:'fake'},{fetch,requestBudget:1,operationTimeoutMs:1000}));
   }
   assert.equal(state.staged!.items[0]!.submission!.excused,excused);
   cycle=new ConfiguredCanonicalCycle(f.storage,deps,f.profile);
   assert.equal((await cycle.inspect())!.staged!.items[0]!.submission!.excused,excused);
   await cycle.step(state); // Pure observation, no additional provider request.
   assert.equal(f.store.getAssignment(42)!.sub_excused,excused===null?null:excused?1:0);
   assert.equal(calls,4);
  }finally{f.db.close();}
 }
});
test('nullable excused does not admit nonboolean values or relax other submission booleans',async()=>{
 const profile=await createRuntimeProfile(config),state=createConfiguredCanvasPageState(profile,{endpoint:{kind:'assignments',courseId:7},maxPages:3,maxItems:100});
 for(const fields of [{excused:'false'},{excused:0},{excused:{}},{excused:null,late:null},{excused:null,missing:null}]){
  const provider=createCanvasProvider(profile,{canvasAccessToken:'fake'},{requestBudget:1,operationTimeoutMs:1000,fetch:async()=>Response.json([{id:42,course_id:7,name:'Synthetic assignment',submission:{assignment_id:42,user_id:123,...fields}}])});
  await assert.rejects(readConfiguredCanvasPage(profile,state,provider));assert.throws(()=>provider.assertOperationComplete());
 }
});

test('future source failures persist sanitized immutable diagnostics without rewriting source admission or canonical data',async()=>{
 for(const mode of ['transport','http','validation'] as const){const f=await fixture();try{
  const cycle=new ConfiguredCanonicalCycle(f.storage,deps,f.profile),start=await cycle.initialize({syntheticOnly:false,cycleId:'CF_diagnostic'});
  const canonicalBefore=f.db.prepare('SELECT * FROM sync_runs').all();
  const provider=createCanvasProvider(f.profile,{canvasAccessToken:'fake-canvas-secret'},{requestBudget:1,operationTimeoutMs:1000,fetch:async()=>{
   if(mode==='transport')throw Error('PRIVATE_ERROR fake-canvas-secret');
   if(mode==='http')return new Response('PRIVATE_BODY',{status:403});
   return Response.json({id:999,email:'PRIVATE_EMAIL'});
  }});
  await assert.rejects(cycle.step(start,provider));
  const restored=new ConfiguredCanonicalCycle(f.storage,deps,f.profile),state=await restored.inspect();
  assert.deepEqual(state,{...start,status:'reading',revision:start.revision+1});assert.deepEqual(f.db.prepare('SELECT * FROM sync_runs').all(),canonicalBefore);
  const raw=(f.db.prepare('SELECT document FROM configured_source_failures_v1').get() as any).document,record=JSON.parse(raw);
  assert.equal(record.phase,'me');assert.equal(record.runId,start.runId);assert.equal(record.sourceRevision,start.revision+1);assert.equal(record.category,mode==='validation'?'response-validation':'provider-request');assert.equal(record.diagnostic.requestsUsed,1);assert.equal(record.diagnostic.firstFailure.httpStatus,mode==='http'?403:null);
  for(const secret of ['PRIVATE_','fake-canvas-secret','school.instructure.com'])assert.equal(raw.includes(secret),false);
  assert.equal(f.db.prepare('SELECT * FROM assignments').all().length,0);
  await assert.rejects(recordSourceFailure(f.storage,f.profile,state!,provider.diagnostic(),'provider-request'));
  assert.equal((f.db.prepare('SELECT document FROM configured_source_failures_v1').get() as any).document,raw);
 }finally{f.db.close();}}
});
