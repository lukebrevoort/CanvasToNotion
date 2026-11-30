import test from 'node:test';
import {CANVAS_USER_AGENT} from '../src/cloudflare/canvas-user-agent.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
test('workerd probes and reconciliation persist immutable evidence across restart and resume only courses GET',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'probe-workerd-')),f=await historicalFixture({initialize:true});let mf:Miniflare|undefined,calls=0;const urls:string[]=[];
 try{
  const initialized=await exportCanonicalState(f.db,f.profile);
  const tables=(f.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all() as any[]).map(t=>({...t,rows:f.db.prepare(`SELECT * FROM ${t.name}`).all()}));
  const context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan,keyVersion:'v1'};
  const fixture={config:f.config,now:f.now,context};
  const kv={'private-provisioning-claim-v1':{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'complete',initializedDigest:initialized.digest},'private-activation-claim-v1':{nonce:'c'.repeat(64),digest:f.snapshot.digest,phase:'claimed'}};
  const output=path.join(dir,'worker.mjs');await build({entryPoints:['test/fixtures/initial-identity-probe-worker.ts'],outfile:output,bundle:true,format:'esm',platform:'browser',external:['cloudflare:workers']});
  const script=await fs.readFile(output,'utf8');
  const options={host:'127.0.0.1',port:0,modules:true,script,compatibilityDate:'2026-07-01',durableObjectsPersist:path.join(dir,'persist'),durableObjects:{PROBE:{className:'Probe',useSQLite:true}},outboundService:async(request:Request)=>{calls++;urls.push(request.url);assert.equal(request.method,'GET');if(calls===1)return new Response('{}',{status:403});if(request.url.includes('/courses'))return Response.json([]);assert.equal(request.url,f.profile.canvasOrigin+'/api/v1/users/self');assert.equal(request.headers.get('User-Agent'),CANVAS_USER_AGENT);return Response.json({id:123,email:'private-fixture@example.invalid'});}};
  mf=new Miniflare(options);
  const stub=async()=>{const ns=await mf!.getDurableObjectNamespace('PROBE');return ns.get(ns.idFromName('fixture'));};
  const setup=await(await stub()).fetch('http://fixture/setup',{method:'POST',body:JSON.stringify({fixture,kv,tables})});assert.equal(setup.status,200,await setup.clone().text());const plan=await setup.json() as any;
  const snapshot=async()=>await(await(await stub()).fetch('http://fixture/snapshot')).json();const before=await snapshot();
  const invoke=async()=>await(await stub()).fetch('http://fixture/probe',{headers:{Plan:plan.planDigest}});
  const outcomes=await Promise.all([invoke(),invoke()]);assert.deepEqual(outcomes.map(x=>x.status).sort(),[200,409]);assert.equal(calls,1);
  const result=await outcomes.find(x=>x.status===200)!.json() as any;assert.equal(result.identityMatches,false);assert.equal(result.httpStatus,403);assert.equal(result.diagnostic.requestsCompleted,1);assert.equal(result.diagnostic.requestsActive,0);assert.deepEqual(await snapshot(),before);
  await mf.dispose();mf=new Miniflare(options);assert.equal((await invoke()).status,409);assert.equal(calls,1);assert.deepEqual(await snapshot(),before);
  const correct=await(await stub()).fetch('http://fixture/corrected',{headers:{Plan:plan.planDigest}});assert.equal(correct.status,200,await correct.clone().text());assert.equal((await correct.json() as any).identityMatches,true);assert.equal(calls,2);assert.deepEqual(await snapshot(),before);
  const originalClaim=await(await(await stub()).fetch('http://fixture/result')).text();
  const reconcile=await(await stub()).fetch('http://fixture/reconcile',{headers:{Plan:plan.planDigest}});assert.equal(reconcile.status,200,await reconcile.clone().text());const receipt=await reconcile.json() as any;assert.equal(receipt.originalOutcome,'unresolved');
  const reconciled=await snapshot() as any;const audit=reconciled.tables.find((t:any)=>t.name==='initial_identity_reconciliation_v1');assert.ok(audit);
  for(const old of (before as any).tables){if(old.name.startsWith('configured_')&&!['configured_credentials_v1'].includes(old.name))continue;assert.deepEqual(reconciled.tables.find((t:any)=>t.name===old.name),old);}
  assert.equal(reconciled.alarm,null);assert.equal(await(await(await stub()).fetch('http://fixture/result')).text(),originalClaim);
  await mf.dispose();mf=new Miniflare(options);assert.deepEqual(await snapshot(),reconciled);
  assert.equal((await(await stub()).fetch('http://fixture/reconcile',{headers:{Plan:plan.planDigest}})).status,409);
  assert.equal((await invoke()).status,409);assert.equal(calls,2);
  const resumed=await(await stub()).fetch('http://fixture/resume');assert.equal(resumed.status,200,await resumed.clone().text());assert.equal(calls,3);assert.ok(urls[2]!.includes('/courses'));assert.equal(urls.filter(u=>u.endsWith('/users/self')).length,2);
  const after=await snapshot() as any;assert.deepEqual(after.tables.find((t:any)=>t.name==='initial_identity_reconciliation_v1'),audit);
  const recorded=await(await(await stub()).fetch('http://fixture/result')).text();assert.equal(recorded.includes('private-fixture'),false);assert.equal(recorded.includes('fake-canvas'),false);
 }finally{await mf?.dispose();f.close();await fs.rm(dir,{recursive:true,force:true});}
});
