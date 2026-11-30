import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {createStore,type AssignmentInput} from '../src/store/core.js';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {exportCanonicalState,CanonicalStateImporter,canonicalTransferDigest,canonicalTransferVersion} from '../src/cloudflare/canonical-transfer.js';
import {createNotionProvider} from '../src/cloudflare/providers.js';
import {projectConfiguredAssignment} from '../src/cloudflare/configured-projection.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';
import type {DurableSqlStorage} from '../src/cloudflare/sqlite-storage.js';
import {configuredHttp} from './fixtures/configured-http.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const config={deploymentId:'pruned-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)};
const deps={now:()=> '2026-11-04T00:00:00.000Z',randomUUID:()=>crypto.randomUUID()};
const marker='2026-11-03T10:11:12.123456-04:00';
function fixture(v2=true,seed=true){
 const db=new Database(':memory:'),store=createStore(db,deps,v2?{prunedAt:true}:undefined);
 if(seed){
  db.prepare("INSERT INTO courses(canvas_id,name,first_seen_at,last_seen_at) VALUES(7,'Original course',?,?)").run(deps.now(),deps.now());
  for(const n of [42,43,44])db.prepare('INSERT INTO assignments(canvas_id,course_id,name,first_seen_at,last_seen_at,due_at) VALUES(?,7,?,?,?,?)').run(n,`Original ${n}`,deps.now(),deps.now(),'2026-11-05T12:00:00-04:00');
  if(v2){db.prepare('UPDATE assignments SET pruned_at=? WHERE canvas_id=42').run(marker);db.prepare("UPDATE assignments SET pruned_at='' WHERE canvas_id=43").run();}
  db.prepare("INSERT INTO pending_assignment_projections VALUES(42,'original-pending',0,'[]',1)").run();
 }
 const storage:DurableSqlStorage={sql:{exec(q,...v){const s=db.prepare(q),rows=s.reader?s.all(...v):(s.run(...v),[]);return {toArray:()=>rows as any};}},transactionSync:f=>db.transaction(f)(),sync:async()=>{}};
 return {db,store,storage};
}
test('V2 exact roundtrip preserves opaque strings/null, all old timestamps, pending and row bytes',async()=>{
 const s=fixture(),t=fixture(true,false),p=await createRuntimeProfile(config);try{
  const before=s.db.prepare('SELECT * FROM assignments ORDER BY canvas_id').all(),schema=s.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all();
  const exported=await exportCanonicalState(s.db,p);assert.equal(canonicalTransferVersion(exported.document,p),2);
  assert.deepEqual(s.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),schema);
  assert.deepEqual(s.db.prepare('SELECT * FROM assignments ORDER BY canvas_id').all(),before);
  await new CanonicalStateImporter(t.storage,p).import(exported.document,exported.digest);
  assert.deepEqual(await exportCanonicalState(t.db,p),exported);assert.deepEqual(t.db.prepare('SELECT * FROM assignments ORDER BY canvas_id').all(),before);
  assert.deepEqual(t.db.prepare('SELECT * FROM pending_assignment_projections').all(),s.db.prepare('SELECT * FROM pending_assignment_projections').all());
 }finally{s.db.close();t.db.close();}
});
test('V1 legacy export/import remains byte-exact and never adds pruned_at',async()=>{
 const s=fixture(false),t=fixture(false,false),p=await createRuntimeProfile(config);try{
  const schema=s.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),exported=await exportCanonicalState(s.db,p);
  assert.equal(canonicalTransferVersion(exported.document,p),1);assert.equal(JSON.parse(exported.document).tables[3].rows[0].length,27);
  assert.deepEqual(s.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),schema);
  await new CanonicalStateImporter(t.storage,p).import(exported.document,exported.digest);assert.deepEqual(await exportCanonicalState(t.db,p),exported);
 }finally{s.db.close();t.db.close();}
});
test('store observation upsert never erases or normalizes marker, while retaining ordinary updates',()=>{
 const f=fixture();try{
  const original=f.store.getAssignment(42)!;
  const input={...original,name:'Observed change',is_quiz:false,sub_late:null,sub_excused:null,sub_missing:null} as unknown as AssignmentInput;
  f.store.upsertAssignment(input);const after=f.store.getAssignment(42)!;
  assert.equal(after.name,'Observed change');assert.equal(after.pruned_at,marker);assert.equal(after.first_seen_at,original.first_seen_at);assert.equal(after.due_at,original.due_at);
  f.store.upsertAssignment({...input,canvas_id:45});assert.equal(f.store.getAssignment(45)!.pruned_at,null);
  // Default legacy store opening also preserves a pre-existing extra column.
  createStore(f.db,deps).upsertAssignment({...input,name:'Second observation'});assert.equal(f.store.getAssignment(42)!.pruned_at,marker);
 }finally{f.db.close();}
});
test('transfer version/schema mismatches and invalid marker data refuse before any rows import',async()=>{
 const p=await createRuntimeProfile(config);
 for(const sourceV2 of [false,true]){const s=fixture(sourceV2),t=fixture(!sourceV2,false);try{
  const exported=await exportCanonicalState(s.db,p),before=t.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all();
  await assert.rejects(new CanonicalStateImporter(t.storage,p).import(exported.document,exported.digest));
  assert.deepEqual(t.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),before);assert.equal((t.db.prepare('SELECT count(*) n FROM assignments').get() as any).n,0);
 }finally{s.db.close();t.db.close();}}
 const s=fixture(),t=fixture(true,false);try{
  const d=JSON.parse((await exportCanonicalState(s.db,p)).document);d.tables[3].rows[0][27]=123;const text=JSON.stringify(d);
  assert.throws(()=>canonicalTransferVersion(text,p));await assert.rejects(new CanonicalStateImporter(t.storage,p).import(text,await canonicalTransferDigest(text)));
  s.db.exec('ALTER TABLE assignments ADD COLUMN unknown_marker TEXT');await assert.rejects(exportCanonicalState(s.db,p));
 }finally{s.db.close();t.db.close();}
});
test('strict optional schema rejects nonnullable/defaulted markers without export migration',async()=>{
 const p=await createRuntimeProfile(config);
 for(const definition of ['TEXT NOT NULL DEFAULT \'\'','INTEGER','TEXT DEFAULT \'value\'']){const f=fixture(false);try{
  f.db.exec(`ALTER TABLE assignments ADD COLUMN pruned_at ${definition}`);const before=f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all();
  await assert.rejects(exportCanonicalState(f.db,p));assert.deepEqual(f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),before);
 }finally{f.db.close();}}
});
test('assignment projection refuses every nonnull marker including malformed numeric with zero requests',async()=>{
 const f=fixture(),p=await createRuntimeProfile(config);try{
  for(const value of [marker,'',0,123]){let calls=0;
   const provider=createNotionProvider(p,{notionAccessToken:'fake-notion'},{fetch:async()=>{calls++;throw Error('No outbound');},requestBudget:50,operationTimeoutMs:20000});
   await assert.rejects(projectConfiguredAssignment(provider,p,{row:{...f.store.getAssignment(42)!,pruned_at:value} as any,pending:{assignment_id:42,revision:'synthetic-revision',is_new:0,changed_fields:'[]',force_details:1},coursePageId:id(8),courseLabel:'Synthetic'}));
   assert.equal(calls,0);assert.equal(f.store.getAssignment(42)!.pruned_at,marker);
  }
 }finally{f.db.close();}
});
test('marked pending work blocks before the first Notion course effect and stays blocked after restart',async()=>{
 const s=fixture(),t=fixture(true,false),p=await createRuntimeProfile(config);try{
  const exported=await exportCanonicalState(s.db,p);await new CanonicalStateImporter(t.storage,p).import(exported.document,exported.digest);
  let now=Date.parse(deps.now());const runtimeDeps={...deps,now:()=>new Date(now).toISOString()};
  const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
  const auth=new ConfiguredCredentialOwner(t.storage,p,key,'v1');await auth.initialize({canvasAccessToken:'fake-canvas',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:now+86400000,notionAccessToken:'fake-notion'});
  const http=configuredHttp(p),make=()=>new ConfiguredSyncRuntime(t.storage,p,runtimeDeps,auth,{fetch:http.fetch,requestBudget:50,operationTimeoutMs:20000},()=>now);
  let runtime=make();await runtime.initialize(exported.digest,'CF_synthetic_containment');
  await assert.rejects(async()=>{for(let i=0;i<20;i++){now=(await runtime.inspect()).wake!.dueAt;await runtime.alarm({setAlarm:async()=>{}});runtime=make();}});
  assert.equal(http.calls.filter(c=>!c.path.startsWith('/api/')).length,0);
  assert.equal(t.store.getAssignment(42)!.pruned_at,marker);assert.equal(t.store.pendingProjectionsForCourse(7).some(p=>p.assignment_id===42),true);
  const count=http.calls.length;runtime=make();await runtime.alarm({setAlarm:async()=>{}});assert.equal(http.calls.length,count);
 }finally{s.db.close();t.db.close();}
});
