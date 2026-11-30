import test from 'node:test';
import {configuredHttp} from './fixtures/configured-http.js';
import {CANVAS_USER_AGENT} from '../src/cloudflare/canvas-user-agent.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
test('workerd read-only course recovery preserves durable audit and advances coverage without another mutation',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'probe-workerd-')),f=await historicalFixture({initialize:true});let mf:Miniflare|undefined,calls=0;const urls:string[]=[];
 try{
  const initialized=await exportCanonicalState(f.db,f.profile);
  const tables=(f.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all() as any[]).map(t=>({...t,rows:f.db.prepare(`SELECT * FROM ${t.name}`).all()}));
  const context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan,keyVersion:'v1'};
  const fixture={config:f.config,now:f.now,context};
  const kv={'private-provisioning-claim-v1':{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'complete',initializedDigest:initialized.digest},'private-activation-claim-v1':{nonce:'c'.repeat(64),digest:f.snapshot.digest,phase:'claimed'}};
  const output=path.join(dir,'worker.mjs');await build({entryPoints:['test/fixtures/course-read-recovery-worker.ts'],outfile:output,bundle:true,format:'esm',platform:'browser',external:['cloudflare:workers']});
  const script=await fs.readFile(output,'utf8');
  const network=configuredHttp(f.profile);let lost=false;
  const options={host:'127.0.0.1',port:0,modules:true,script,compatibilityDate:'2026-07-01',durableObjectsPersist:path.join(dir,'persist'),durableObjects:{PROBE:{className:'Probe',useSQLite:true}},outboundService:async(request:Request)=>{calls++;urls.push(request.method+' '+request.url);const u=new URL(request.url);
   if(u.origin===f.profile.canvasOrigin&&u.pathname.endsWith('/assignments'))return Response.json([]);
   const response=await network.fetch(request.url,{method:request.method,headers:request.headers,...(request.method!=='GET'?{body:await request.text()}: {})});
   if(u.pathname==='/v1/pages'&&request.method==='POST'&&!lost){lost=true;return new Response('{}',{status:500});}
   return response;}};

  mf=new Miniflare(options);
  const stub=async()=>{const ns=await mf!.getDurableObjectNamespace('PROBE');return ns.get(ns.idFromName('fixture'));};
  const setup=await(await stub()).fetch('http://fixture/setup',{method:'POST',body:JSON.stringify({fixture,kv,tables})});assert.equal(setup.status,200,await setup.clone().text());const plan=await setup.json() as any;
  const snapshot=async()=>await(await(await stub()).fetch('http://fixture/snapshot')).json();const before=await snapshot();
  const invoke=async()=>await(await stub()).fetch('http://fixture/recover',{headers:{Plan:plan.planDigest}});
  const callsBefore=calls,mutationBefore=urls.filter(u=>/^(PATCH|DELETE) |^POST .*\/v1\/pages/.test(u)).length;
  const outcomes=await Promise.all([invoke(),invoke()]);assert.deepEqual(outcomes.map(x=>x.status).sort(),[200,409]);assert.ok(calls>callsBefore);
  const receipt=await outcomes.find(x=>x.status===200)!.json() as any;assert.equal(receipt.phase,'reconciled');
  assert.equal(urls.filter(u=>/^(PATCH|DELETE) |^POST .*\/v1\/pages/.test(u)).length,mutationBefore);
  const recovered=await snapshot() as any,audit=recovered.tables.find((t:any)=>t.name==='course_read_recovery_v1');assert.ok(audit);
  for(const name of ['meta','sync_runs','courses','assignments','snapshots','pending_assignment_projections'])assert.deepEqual(recovered.tables.find((t:any)=>t.name===name),(before as any).tables.find((t:any)=>t.name===name));
  const recoveryCalls=calls;await mf.dispose();mf=new Miniflare(options);assert.deepEqual(await snapshot(),recovered);assert.equal((await invoke()).status,409);assert.equal(calls,recoveryCalls);
  const resumed=await(await stub()).fetch('http://fixture/resume');assert.equal(resumed.status,200,await resumed.clone().text());assert.equal(calls,recoveryCalls);
  const after=await snapshot() as any;assert.deepEqual(after.tables.find((t:any)=>t.name==='course_read_recovery_v1'),audit);
  const runtime=JSON.parse(after.tables.find((t:any)=>t.name==='configured_runtime_v1').rows[0].document);assert.equal(runtime.stage,'coverage');assert.equal(runtime.courses.length,1);
 }finally{await mf?.dispose();f.close();await fs.rm(dir,{recursive:true,force:true});}
});
