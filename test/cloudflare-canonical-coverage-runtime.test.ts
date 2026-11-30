import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

test('actual workerd coverage keeps bounded cross-batch outcomes, exact acknowledgments and scope across restart',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'canonical-coverage-dummy-'));
 const bundle=await build({entryPoints:['test/fixtures/cloudflare-canonical-coverage-worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2023',metafile:true});
 assert.equal(Object.keys(bundle.metafile!.inputs).some(p=>/node_modules|src\/(?:config|store\/db)/.test(p)),false);
 let outbound=0;
 const start=()=>new Miniflare({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,outboundService:()=>{outbound++;throw Error('No outbound allowed');},durableObjects:{COVERAGE:{className:'SyntheticCanonicalCoverageObject',useSQLite:true}},durableObjectsPersist:directory});
 let mf=start();
 const call=async(name:string,action:string,extra:object={})=>{const r=await mf.dispatchFetch(`http://localhost/${name}`,{method:'POST',body:JSON.stringify({action,...extra})});return {status:r.status,body:await r.json() as any};};
 const ok=async(name:string,action:string,extra:object={})=>{const r=await call(name,action,extra);assert.equal(r.status,200,JSON.stringify(r.body));return r.body;};
 const restart=async()=>{await mf.dispose();mf=start();};
 try{
  const initial=await ok('normal','initialize');assert.equal(initial.coverage.entries.length,3);assert.equal(initial.excluded.length,1);
  assert.equal(initial.runs[0].status,'running');assert.equal(initial.watermark,null);
  const projected=await ok('normal','outcome',{id:990000100,pushed:true,generation:0});assert.equal(projected.pending.length,2);
  const deferred=await ok('normal','outcome',{id:990000101,pushed:false,generation:1});assert.equal(deferred.pending.length,2);
  assert.deepEqual(deferred.coverage.entries,initial.coverage.entries);assert.equal(deferred.coverage.outcomes.length,2);
  assert.deepEqual(deferred.coverage.outcomes.map((o:any)=>[o.generation,o.pushed,o.acknowledged]),[[0,true,true],[1,false,false]]);
  await restart();assert.deepEqual(await ok('normal','inspect'),deferred);
  assert.equal((await call('normal','outcome',{id:990000101,pushed:false})).status,409);
  assert.deepEqual(await ok('normal','inspect'),deferred);
  const completed=await ok('normal','outcome',{id:990000102,generation:2});assert.equal(completed.coverage.outcomes.length,3);assert.equal(completed.pending.length,1);assert.deepEqual(completed.excluded,initial.excluded);assert.equal(completed.runs[0].status,'running');assert.equal(completed.watermark,null);
  await ok('rollback','initialize');const before=await ok('rollback','inspect');assert.equal((await call('rollback','rollback')).status,409);assert.deepEqual(await ok('rollback','inspect'),before);await restart();assert.deepEqual(await ok('rollback','inspect'),before);
  await ok('stale','initialize');assert.equal((await call('stale','stale')).status,409);const stale=await ok('stale','inspect');assert.equal(stale.coverage.outcomes.length,0);assert.equal(stale.pending.length,3);
  await ok('loss','initialize');const lost=await call('loss','loss');assert.equal(lost.status,409);assert.match(lost.body.error,/uncertain/);assert.equal((await call('loss','outcome',{id:990000101})).status,409);const retained=await ok('loss','inspect');assert.equal(retained.coverage.outcomes.length,1);assert.equal(retained.pending.length,2);await restart();assert.deepEqual(await ok('loss','inspect'),retained);
  const raced=await call('capture-race','initialize',{captureRace:true});assert.equal(raced.status,409);assert.match(raced.body.error,/stale/);const raceView=await ok('capture-race','inspect');assert.equal(raceView.coverage,null);assert.equal(raceView.pending.length,3);
  await ok('entry-tamper','initialize');assert.equal((await call('entry-tamper','tamper')).status,409);
  await ok('outcome-tamper','initialize');await ok('outcome-tamper','outcome');assert.equal((await call('outcome-tamper','tamper',{target:'outcome'})).status,409);
  for(const [name,extra] of [['count-cap',{count:1001}],['byte-cap',{count:8,bytes:600000}]] as const){const refused=await call(name,'initialize',extra);assert.equal(refused.status,409,JSON.stringify(refused.body));assert.match(refused.body.error,/capacity/);const view=await ok(name,'inspect');assert.equal(view.coverage,null);assert.equal(view.pending.length,extra.count);assert.equal(view.runs[0].status,'running');assert.equal(view.watermark,null);}
  assert.equal(outbound,0);
 }finally{await mf.dispose();await fs.rm(directory,{recursive:true,force:true});}
});
