import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
test('actual workerd SQLite and alarm callback run configured projection through two verified cycles',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'configured-runtime-'));let mf:Miniflare|undefined;
 try{
  const file=path.join(dir,'worker.mjs');await build({entryPoints:['test/fixtures/cloudflare-configured-runtime-worker.ts'],outfile:file,bundle:true,format:'esm',platform:'browser',target:'es2022'});
  mf=new Miniflare({modules:true,script:await fs.readFile(file,'utf8'),compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,outboundService:()=>{throw Error('No outbound network');},durableObjects:{TEST:{className:'ConfiguredRuntimeFixture',useSQLite:true}}});
  const call=async(action:string)=>{const response=await mf!.dispatchFetch('http://fixture'+action);const body=await response.json() as any;assert.equal(response.status,200,JSON.stringify(body));return body;};
  await call('/initialize');await call('/arm');let state:any;
  for(let i=0;i<30;i++){state=await call('/inspect');if(state.alarms>0&&state.wake.phase==='ready'&&state.state.revision>0)break;await new Promise(r=>setTimeout(r,50));}
  assert.ok(state.alarms>0);await call('/disarm');
  for(let i=0;i<40&&state.state.cycle<2;i++)state=await call('/advance');
  assert.equal(state.state.cycle,2);assert.deepEqual(state.runs,[{status:'ok'},{status:'ok'},{status:'running'}]);assert.equal(state.state.archive.cycles,2);
 }finally{await mf?.dispose();await fs.rm(dir,{recursive:true,force:true});}
});
