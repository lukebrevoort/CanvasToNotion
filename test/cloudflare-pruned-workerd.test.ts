import test from 'node:test';import assert from 'node:assert/strict';
import Database from 'better-sqlite3';import {build} from 'esbuild';import {Miniflare} from 'miniflare';
import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {createStore} from '../src/store/core.js';import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
test('actual workerd private provisioning selects V2 schema and status rehashes preserved markers across restart',async()=>{
 const db=new Database(':memory:'),directory=await fs.mkdtemp(path.join(os.tmpdir(),'pruned-workerd-'));let mf:Miniflare|undefined;
 try{
  const now=Date.now(),stamp='2026-11-03T10:11:12.123456-04:00',deps={now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()};
  createStore(db,deps,{prunedAt:true});
  db.prepare("INSERT INTO courses(canvas_id,name,first_seen_at,last_seen_at) VALUES(7,'Synthetic',?,?)").run(deps.now(),deps.now());
  for(const [n,marker]of [[42,stamp],[43,null],[44,'']] as const)db.prepare("INSERT INTO assignments(canvas_id,course_id,name,first_seen_at,last_seen_at,pruned_at) VALUES(?,7,'Synthetic',?,?,?)").run(n,deps.now(),deps.now(),marker);
  db.prepare("INSERT INTO pending_assignment_projections VALUES(42,'synthetic-pending',0,'[]',1)").run();
  const config={deploymentId:'pruned-workerd',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)},profile=await createRuntimeProfile(config),snapshot=await exportCanonicalState(db,profile);
  assert.equal(JSON.parse(snapshot.document).schemaVersion,2);
  const target=await build({entryPoints:['test/fixtures/private-provisioning-worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers']}),bridge=await build({entryPoints:['src/cloudflare/private-provisioning-bridge.ts'],bundle:true,write:false,format:'esm',platform:'browser'});
  // Manifest V1 (no historical exclusion) is independent of canonical format V2.
  const manifest={version:1,accountId:'a'.repeat(32),objectName:'pruned-fixture',objectId:'0'.repeat(64),profileFingerprint:profile.fingerprint,snapshotDigest:snapshot.digest,nonce:'b'.repeat(64),issuedAt:now-1000,expiresAt:now+300000,cutoverReference:'CF_synthetic_containment'};
  const bindings={SYNC_ENABLED:'false',SYNC_PROFILE:JSON.stringify(config),SYNC_ACCOUNT_ID:manifest.accountId,PROVISION_OBJECT_NAME:manifest.objectName,PROVISION_CAPABILITY:'c'.repeat(64),PROVISION_MANIFEST:JSON.stringify(manifest),SYNC_ENVELOPE_KEY:Buffer.alloc(32,7).toString('base64'),SYNC_KEY_VERSION:'v1'};
  let calls=0;const options=()=>({host:'127.0.0.1',port:0,durableObjectsPersist:directory,workers:[{name:'bridge',modules:true,script:bridge.outputFiles[0]!.text,compatibilityDate:'2026-07-01',serviceBindings:{PRIVATE_PROVISIONING:{name:'target',entrypoint:'PrivateProvisioning'}}},{name:'target',modules:true,script:target.outputFiles[0]!.text,compatibilityDate:'2026-07-01',bindings,durableObjects:{SYNC_OBJECT:{className:'ConfiguredCanvasSyncObject',useSQLite:true}},outboundService:()=>{calls++;throw Error('No provider access');}}]});
  mf=new Miniflare(options());let ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');manifest.objectId=ns.idFromName(manifest.objectName).toString();bindings.PROVISION_MANIFEST=JSON.stringify(manifest);await mf.setOptions(options());
  const headers={Authorization:`Bearer ${bindings.PROVISION_CAPABILITY}`};
  const body=JSON.stringify({nonce:manifest.nonce,document:snapshot.document,credentials:{canvasAccessToken:'fake-canvas',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:now+86400000,notionAccessToken:'fake-notion'}});
  const provisioned=await mf.dispatchFetch('http://127.0.0.1/provision',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body});assert.equal(provisioned.status,200,await provisioned.clone().text());
  const before=await mf.dispatchFetch('http://127.0.0.1/status',{headers});assert.equal(before.status,200,await before.clone().text());const receipt=await before.json();
  await mf.dispose();mf=new Miniflare(options());
  const after=await mf.dispatchFetch('http://127.0.0.1/status',{headers});assert.equal(after.status,200,await after.clone().text());assert.deepEqual(await after.json(),receipt);
  ns=await mf.getDurableObjectNamespace('SYNC_OBJECT','target');const object=ns.get(ns.idFromName(manifest.objectName));
  const stored=await(await object.fetch('http://private/snapshot-test-only')).json() as any;
  assert.deepEqual(stored.rows.find((t:any)=>t.name==='assignments').rows,db.prepare('SELECT * FROM assignments ORDER BY canvas_id').all());
  assert.deepEqual(stored.rows.find((t:any)=>t.name==='pending_assignment_projections').rows,db.prepare('SELECT * FROM pending_assignment_projections').all());
  assert.equal(stored.alarm,null);assert.equal(calls,0);
 }finally{await mf?.dispose();db.close();await fs.rm(directory,{recursive:true,force:true});}
});
