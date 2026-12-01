import {configuredHttp} from './fixtures/configured-http.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {createStore} from '../src/store/core.js';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {exportCanonicalState,CanonicalStateImporter} from '../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';
import type {DurableSqlStorage} from '../src/cloudflare/sqlite-storage.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
async function fixture(mode='normal',options={requestBudget:50}){
 const db=new Database(':memory:');let now=Date.parse('2026-11-04T00:00:00Z'),fault=false;
 const deps={now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()};createStore(db,deps);
 const storage:DurableSqlStorage={sql:{exec(q,...v){if(q.includes('CREATE TABLE')&&q.trim().split(';').filter(Boolean).length>1){db.exec(q);return {toArray:()=>[]};}const s=db.prepare(q);const r=s.reader?s.all(...v):(s.run(...v),[]);return {toArray:()=>r as any};}},transactionSync:f=>db.transaction(()=>{const result=f();if(mode==='rollback-final'&&(db.prepare('SELECT status FROM sync_runs ORDER BY id DESC LIMIT 1').get() as any)?.status==='ok')throw Error('Final transaction rollback');return result;})(),sync:async()=>{if(fault)throw Error('Lost sync');}};
 const profile=await createRuntimeProfile({deploymentId:'runtime-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)});
 const transferred=await exportCanonicalState(db,profile);await new CanonicalStateImporter(storage,profile).import(transferred.document,transferred.digest);
 const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(storage,profile,key,'v1');await auth.initialize({canvasAccessToken:'fake-canvas',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:mode==='refresh'?now:now+86400000,notionAccessToken:'fake-notion'});
 const {fetch,pages,blocks,calls,setDescription}=configuredHttp(profile,mode);
 if(mode==='import-drift')db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('changed-after-import','value');
 const owner=()=>new ConfiguredSyncRuntime(storage,profile,deps,auth,{fetch,requestBudget:options.requestBudget,operationTimeoutMs:20000,maxResponseBytes:1048576},()=>now);
 let runtime=owner();await runtime.initialize(transferred.digest,'CF_test_containment');
 const advance=async()=>{const state=await runtime.inspect();now=state.wake!.dueAt;await runtime.alarm({setAlarm:async()=>{}});};
 return {db,pages,blocks,calls,advance,owner,setDescription,get runtime(){return runtime;},restart:()=>{runtime=owner();},setFault:()=>{fault=true;}};
}
test('private initial arm verifies exact import and ready state without provider calls',async()=>{
 const f=await fixture();try{
  const digest=JSON.parse((f.db.prepare('SELECT document FROM canonical_import_v1').get() as any).document).digest;
  const alarms:number[]=[];const port={setAlarm:async(at:number)=>{alarms.push(at);}};
  await assert.rejects(f.runtime.armInitial('f'.repeat(64),'CF_test_containment',port,Number.MAX_SAFE_INTEGER));
  await assert.rejects(f.runtime.armInitial(digest,'CF_wrong_containment',port,Number.MAX_SAFE_INTEGER));
  await assert.rejects(f.runtime.armInitial(digest,'CF_test_containment',port,0));
  assert.deepEqual(alarms,[]);
  await f.runtime.armInitial(digest,'CF_test_containment',port,Number.MAX_SAFE_INTEGER);assert.equal(alarms.length,1);assert.equal(f.calls.length,0);
  await f.advance();await assert.rejects(f.runtime.armInitial(digest,'CF_test_containment',port,Number.MAX_SAFE_INTEGER));assert.equal(alarms.length,1);
 }finally{f.db.close();}
});
test('private initial arm rejects canonical drift before scheduling',async()=>{
 const f=await fixture();try{
  const digest=JSON.parse((f.db.prepare('SELECT document FROM canonical_import_v1').get() as any).document).digest;
  f.db.prepare("UPDATE sync_runs SET status='error'").run();let arms=0;
  await assert.rejects(f.runtime.armInitial(digest,'CF_test_containment',{setAlarm:async()=>{arms++;}},Number.MAX_SAFE_INTEGER));assert.equal(arms,0);assert.equal(f.calls.length,0);
 }finally{f.db.close();}
});
test('configured automatic cycle projects, verifies, finalizes and starts next cycle with retained history',async()=>{
 const f=await fixture();try{
  for(let n=0;n<35&&(await f.runtime.inspect()).state.cycle<2;n++){await f.advance();f.restart();}
  const result=await f.runtime.inspect();assert.equal(result.state.cycle,2);
  assert.deepEqual(f.db.prepare('SELECT status FROM sync_runs ORDER BY id').all(),[{status:'ok'},{status:'ok'},{status:'running'}]);
  assert.equal((f.db.prepare('SELECT count(*) n FROM pending_assignment_projections').get() as any).n,0);
  assert.equal(Object.keys(f.pages).length,2);assert.equal(result.state.archive?.cycles,2);
  assert.equal(result.state.source.since,(f.db.prepare('SELECT started_at FROM sync_runs WHERE id=2').get() as any).started_at);
 }finally{f.db.close();}
});
test('empty configured scope finalizes without fabricated provider writes',async()=>{
 const f=await fixture('empty');try{for(let n=0;n<15&&(await f.runtime.inspect()).state.cycle<1;n++)await f.advance();assert.equal((await f.runtime.inspect()).state.cycle,1);assert.equal(Object.keys(f.pages).length,0);}finally{f.db.close();}
});
test('refresh is separately admitted and automatic cycle continues with its new generation',async()=>{
 const f=await fixture('refresh');try{await f.advance();assert.equal(f.calls.filter(c=>c.path.endsWith('/token')).length,1);assert.equal((await f.runtime.inspect()).state.stage,'source');await f.advance();assert.equal((await f.runtime.inspect()).state.source.phase,'courses');}finally{f.db.close();}
});
test('lost create response blocks recovered wake without duplicate projection or success watermark',async()=>{
 const f=await fixture('lost-create');try{await assert.rejects(async()=>{for(let n=0;n<20;n++)await f.advance();});const count=f.calls.length;f.restart();await f.runtime.alarm({setAlarm:async()=>{}});assert.equal(f.calls.length,count);assert.equal((f.db.prepare('SELECT status FROM sync_runs').get() as any).status,'running');assert.equal((f.db.prepare('SELECT count(*) n FROM pending_assignment_projections').get() as any).n,1);}finally{f.db.close();}
});

test('changed assignment preserves manual properties, Notes and historical Activity through exact acknowledgment',async()=>{
 const f=await fixture('changes');try{
  while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();
  const page=Object.values(f.pages).find(p=>p.properties.AssignmentID)!;page.properties.Hidden.checkbox=true;page.properties['In Progress'].checkbox=true;
  const note={object:'block',id:id(900),type:'paragraph',has_children:false,archived:false,in_trash:false,parent:{type:'page_id',page_id:page.id},paragraph:{rich_text:[{type:'text',text:{content:'Private user note'}}]}};
  f.blocks[page.id]!.push(note);
  await f.advance();while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();
  assert.equal(page.properties.Name.title[0].text.content,'[TEST] Changed assignment');assert.equal(page.properties.Hidden.checkbox,true);assert.equal(page.properties['In Progress'].checkbox,true);
  assert.deepEqual(f.blocks[page.id]!.find(b=>b.id===id(900)),note);assert.ok(JSON.stringify(f.blocks[page.id]).includes('revision='));
  assert.equal((f.db.prepare('SELECT count(*) n FROM pending_assignment_projections').get() as any).n,0);
 }finally{f.db.close();}
});
test('frozen existing page is deferred without body reads or writes and retains its pending revision',async()=>{
 const f=await fixture('changes');try{
  while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();
  const page=Object.values(f.pages).find(p=>p.properties.AssignmentID)!;page.properties['Do Not Sync'].checkbox=true;
  f.blocks[page.id]=[]; // Frozen body may be unconventional; it is never touched.
  const start=f.calls.length;await f.advance();while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();
  assert.equal(f.calls.slice(start).filter(c=>c.path.includes(page.id)&&c.method!=='GET').length,0);
  assert.equal(f.calls.slice(start).filter(c=>c.path===`/v1/blocks/${page.id}/children`).length,0);
  assert.equal((f.db.prepare('SELECT count(*) n FROM pending_assignment_projections').get() as any).n,1);
  assert.equal((await f.runtime.inspect()).state.source.finalization?.deferred,1);
 }finally{f.db.close();}
});
test('canonical drift after captured coverage blocks mutation and final success',async()=>{
 const f=await fixture();try{
  while((await f.runtime.inspect()).state.stage!=='assignment')await f.advance();
  f.db.prepare('UPDATE assignments SET name=? WHERE canvas_id=42').run('Concurrent mutation');const calls=f.calls.length;
  await assert.rejects(f.advance());assert.equal(f.calls.length,calls);assert.equal((f.db.prepare('SELECT status FROM sync_runs').get() as any).status,'running');
 }finally{f.db.close();}
});

test('Details replacement with too many requests leaves the existing page intact',async()=>{
 const f=await fixture('changes');try{
  while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();
  const page=Object.values(f.pages).find(p=>p.properties.AssignmentID)!;
  const template=f.blocks[page.id]!.find(b=>b.type==='paragraph')!;
  f.blocks[page.id]!.splice(1,0,...Array.from({length:45},(_,i)=>({...structuredClone(template),id:id(800+i)})));
  await f.advance();while((await f.runtime.inspect()).state.stage!=='assignment')await f.advance();
  await assertAssignmentRejectedWithoutWrites(f);
 }finally{f.db.close();}
});

async function assertAssignmentRejectedWithoutWrites(f:Awaited<ReturnType<typeof fixture>>){
 const before=structuredClone({pages:f.pages,blocks:f.blocks});
 const count=f.calls.length;
 await assert.rejects(f.advance());
 assert.deepEqual(f.calls.slice(count).filter(c=>['PATCH','DELETE'].includes(c.method)||c.path==='/v1/pages'),[]);
 assert.deepEqual({pages:f.pages,blocks:f.blocks},before);
 assert.equal((f.db.prepare('SELECT count(*) n FROM pending_assignment_projections').get() as any).n,1);
}

test('serialized Details over the transport limit prevent assignment page creation',async()=>{
 const f=await fixture();try{
  f.setDescription(`<p>${'a'.repeat(1900)}</p>`.repeat(40));
  while((await f.runtime.inspect()).state.stage!=='assignment')await f.advance();
  await assertAssignmentRejectedWithoutWrites(f);
 }finally{f.db.close();}
});

test('UTF-8 and JSON escaping in a later Details batch prevent assignment page edits',async()=>{
 const f=await fixture('changes');try{
  while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();
  // Only the tail batch is oversized. Its text fits in fewer than 65,536
  // UTF-16 code units, so a character-count preflight would miss it.
  const tail='😀&quot;\\'.repeat(450);
  f.setDescription('<p>Short</p>'.repeat(84)+`<p><strong>${tail}</strong>${tail}<i>${tail}</i>${tail}</p>`.repeat(6));
  await f.advance();while((await f.runtime.inspect()).state.stage!=='assignment')await f.advance();
  await assertAssignmentRejectedWithoutWrites(f);
 }finally{f.db.close();}
});

for(const enough of [false,true])test(`two paginated Details readbacks ${enough?'fit exactly':'exceed the budget by one request'}`,async()=>{
 const options={requestBudget:50};
 const f=await fixture('partial-details',options);try{
  while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();
  const page=Object.values(f.pages).find(p=>p.properties.AssignmentID)!;
  const roots=f.blocks[page.id]!;
  const deleteCount=roots.length-2; // A new assignment ends with the two Notes blocks.
  const note=roots.at(-1)!;
  roots.push(...Array.from({length:100-roots.length},(_,i)=>({...structuredClone(note),id:id(800+i)})));
  f.setDescription('<p>Short</p>'.repeat(90));
  await f.advance();while((await f.runtime.inspect()).state.stage!=='assignment')await f.advance();
  // Discovery (4), property write and freeze read (2), initial list (1),
  // Details appends and their two-page readbacks (6), Activity (7),
  // final page and root readback (3), and final identity query (1).
  const expectedRequests=24+deleteCount;
  options.requestBudget=expectedRequests-(enough?0:1);
  f.restart();
  if(!enough){await assertAssignmentRejectedWithoutWrites(f);return;}
  const count=f.calls.length;
  await f.advance();
  assert.equal(f.calls.length-count,expectedRequests);
  assert.equal((await f.runtime.inspect()).state.stage,'finalization');
 }finally{f.db.close();}
});
test('successor alarm rejection can be repaired by the same owner without replay',async()=>{
 const f=await fixture();try{
  let arms=0;await assert.rejects(f.runtime.alarm({setAlarm:async()=>{if(++arms===2)throw Error('Lost arm');}}));
  const calls=f.calls.length;await f.runtime.alarm({setAlarm:async()=>{}});assert.equal(f.calls.length,calls);
  await f.advance();assert.equal((await f.runtime.inspect()).state.source.phase,'groups');
 }finally{f.db.close();}
});

test('malformed live freeze state prevents further body mutations and acknowledgment',async()=>{
 const f=await fixture('malformed-freeze');try{
  while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();await f.advance();
  await assert.rejects(async()=>{for(let i=0;i<20;i++)await f.advance();});
  assert.equal((f.db.prepare('SELECT count(*) n FROM pending_assignment_projections').get() as any).n,1);
  assert.equal(JSON.stringify(f.blocks).includes('revision='),false);
 }finally{f.db.close();}
});
test('rolled-back final publication cannot advance the successful watermark or next cycle',async()=>{
 const f=await fixture('rollback-final');try{
  await assert.rejects(async()=>{for(let i=0;i<20;i++)await f.advance();});
  assert.equal((f.db.prepare('SELECT status FROM sync_runs').get() as any).status,'running');const count=f.calls.length;f.restart();await f.runtime.alarm({setAlarm:async()=>{}});assert.equal(f.calls.length,count);
 }finally{f.db.close();}
});
test('bootstrap rejects canonical content changed after import',async()=>{await assert.rejects(fixture('import-drift'));});

test('foreign namespace rejection never migrates canonical schema or data',async()=>{
 const f=await fixture();try{
  f.db.exec("CREATE TABLE synthetic_unrelated_evidence(document TEXT); INSERT INTO synthetic_unrelated_evidence VALUES('untouched')");
  const schema=f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),data=f.db.prepare('SELECT * FROM assignments').all();
  assert.throws(f.owner);assert.deepEqual(f.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),schema);assert.deepEqual(f.db.prepare('SELECT * FROM assignments').all(),data);
 }finally{f.db.close();}
});

test('deployment candidate remains inert without activation and cannot provision itself',async()=>{
 const {ConfiguredCanvasSyncObject,default:worker}=await import('../src/cloudflare/configured-worker.js');let calls=0;
 const storage:DurableSqlStorage&{setAlarm(n:number):Promise<void>}={sql:{exec(){calls++;throw Error('Unexpected storage');}},transactionSync:f=>f(),sync:async()=>{},setAlarm:async()=>{calls++;}};
 const disabled=new ConfiguredCanvasSyncObject({storage},{});await disabled.alarm();assert.equal(calls,0);assert.equal((await disabled.fetch()).status,404);assert.equal((await worker.fetch()).status,404);
 await assert.rejects(new ConfiguredCanvasSyncObject({storage},{SYNC_ENABLED:'true'}).alarm());assert.equal(calls,0);
});

test('unexpected created page destination cannot authorize body writes',async()=>{
 const f=await fixture('wrong-created-parent');try{
  await assert.rejects(async()=>{for(let n=0;n<20;n++)await f.advance();});
  assert.equal(f.calls.filter(c=>c.path.includes('/blocks/')&&c.method!=='GET').length,0);
  assert.equal((f.db.prepare('SELECT count(*) n FROM pending_assignment_projections').get() as any).n,1);
 }finally{f.db.close();}
});

test('configured recurring runtime retries one transient assignment-groups GET and keeps the cycle healthy',async()=>{
 const f=await fixture('transient-canvas-groups');try{
  while((await f.runtime.inspect()).state.stage!=='next-cycle')await f.advance();
  assert.deepEqual(f.calls.filter(c=>c.path.endsWith('/assignment_groups')).map(c=>c.method),['GET','GET']);
  assert.equal((f.db.prepare('SELECT status FROM sync_runs').get() as any).status,'ok');
 }finally{f.db.close();}
});
test('permanent Canvas assignment-groups error does not replay or project; exact code survives runtime restart',async()=>{
 const f=await fixture('denied-canvas-groups');try{
  await f.advance();await f.advance();await assert.rejects(f.advance());
  f.restart();await f.runtime.alarm({setAlarm:async()=>assert.fail('unsafe successor alarm')});
  const snapshot=await f.runtime.inspect(),failure=(f.db.prepare('SELECT document FROM configured_source_failures_v1').get() as any).document;
  assert.equal(snapshot.gate.phase,'uncertain');assert.equal(snapshot.state.source.phase,'groups');
  assert.equal(f.calls.filter(c=>c.path.endsWith('/assignment_groups')).length,1);
  assert.equal(Object.keys(f.pages).length,0);
  assert.equal(JSON.parse(failure).diagnostic.firstFailure.httpStatus,403);
  assert.ok(!failure.includes('private denied body'));
 }finally{f.db.close();}
});
