import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {ConfiguredWakeDriver,deliverConfiguredAlarm,type DummyStageOwner} from '../src/cloudflare/dummy-wake.js';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import type {DurableSqlStorage} from '../src/cloudflare/sqlite-storage.js';
const config={deploymentId:'wake',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444'};
async function fixture(){const db=new Database(':memory:');const storage:DurableSqlStorage={sql:{exec(q,...v){const s=db.prepare(q),r=s.reader?s.all(...v):(s.run(...v),[]);return {toArray:()=>r as any};}},transactionSync:f=>db.transaction(f)(),sync:async()=>{}};const p=await createRuntimeProfile(config),driver=new ConfiguredWakeDriver(storage,p);await driver.initialize(100000);let now=100000,effects=0;const owner:DummyStageOwner={now:()=>now,verify:async()=>{},step:async()=>{effects++;return {complete:true};}};return {db,p,storage,driver,owner,setNow:(t:number)=>{now=t;},effects:()=>effects};}
test('successor re-arm failure leaves a durable watchdog that can advance verified ready work after reconstruction',async()=>{
  const f=await fixture();try{
    let armed=0,sets=0;
    await assert.rejects(deliverConfiguredAlarm(f.driver,{setAlarm:async t=>{if(++sets===2)throw Error('dummy arm failure');armed=t;}},f.owner));
    assert.equal(armed,130000);assert.equal(f.effects(),1);assert.equal((await f.driver.inspect())?.phase,'ready');
    f.setNow(armed);
    assert.equal(await deliverConfiguredAlarm(new ConfiguredWakeDriver(f.storage,f.p),{setAlarm:async t=>{armed=t;}},f.owner),'advanced');
    assert.equal(f.effects(),2);assert.equal(armed,190000);
  }finally{f.db.close();}
});
test('failed pre-arm never claims or executes; interrupted work is never replayed by watchdog',async()=>{
  const f=await fixture();try{
    await assert.rejects(deliverConfiguredAlarm(f.driver,{setAlarm:async()=>{throw Error('dummy arm unavailable');}},f.owner));
    assert.equal(f.effects(),0);assert.equal((await f.driver.inspect())?.phase,'ready');
    let armed=0;
    await assert.rejects(deliverConfiguredAlarm(f.driver,{setAlarm:async t=>{armed=t;}},{...f.owner,step:async()=>{throw Error('dummy interrupted step');}}));
    assert.equal(armed,130000);f.setNow(armed);
    assert.equal(await deliverConfiguredAlarm(new ConfiguredWakeDriver(f.storage,f.p),{setAlarm:async()=>{throw Error('must not rearm blocked work');}},f.owner),'blocked');
    assert.equal(f.effects(),0);assert.equal((await f.driver.inspect())?.phase,'running');
  }finally{f.db.close();}
});
test('early delivery rearms exact due time, and successful finalization waits two hours without catch-up bursts',async()=>{
  const f=await fixture();try{
    let armed=0;const alarm={setAlarm:async(t:number)=>{armed=t;}};
    f.setNow(99000);assert.equal(await deliverConfiguredAlarm(f.driver,alarm,f.owner),'early');assert.equal(armed,100000);assert.equal(f.effects(),0);
    for(let stage=0;stage<5;stage++){f.setNow((await f.driver.inspect())!.dueAt);assert.equal(await deliverConfiguredAlarm(f.driver,alarm,f.owner),'advanced');}
    const wake=(await f.driver.inspect())!;assert.equal(wake.stage,'next-cycle');assert.equal(wake.dueAt,7430000);assert.equal(armed,wake.dueAt);assert.equal(f.effects(),5);
  }finally{f.db.close();}
});

test('configured wake receives an actual workerd alarm, arms its successor and retains it across restart',async()=>{
  const {build}=await import('esbuild'),{Miniflare}=await import('miniflare');
  const fs=await import('node:fs/promises'),path=await import('node:path'),os=await import('node:os');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'configured-wake-'));
  const bundle=await build({entryPoints:['test/fixtures/cloudflare-configured-wake-worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2023'});
  let outbound=0;
  const start=()=>new Miniflare({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,outboundService:()=>{outbound++;throw Error('No outbound');},durableObjects:{WAKE:{className:'ConfiguredWakeFixture',useSQLite:true}},durableObjectsPersist:directory});
  let mf=start();try{
    const call=async(action:string)=>await (await mf.dispatchFetch(`http://localhost/${action}`)).json() as any;
    await call('initialize');let state=await call('inspect');const deadline=Date.now()+3000;
    while(state.wake.revision===0&&Date.now()<deadline){await new Promise(r=>setTimeout(r,20));state=await call('inspect');}
    assert.equal(state.wake.revision,1);assert.equal(state.alarm,state.wake.dueAt);
    await mf.dispose();mf=start();const restored=await call('inspect');assert.deepEqual(restored,state);
    await call('disarm');assert.equal(outbound,0);
  }finally{await mf.dispose();await fs.rm(directory,{recursive:true,force:true});}
});

test('Notion continuation budget survives restart and early alarm cannot burst',async()=>{
 const f=await fixture();try{
  const alarm={setAlarm:async(_:number)=>{}};
  await deliverConfiguredAlarm(f.driver,alarm,f.owner);
  f.setNow(105000);
  const owner={...f.owner,step:async()=>({complete:false})};
  await deliverConfiguredAlarm(f.driver,alarm,owner);
  const restored=new ConfiguredWakeDriver(f.storage,f.p);
  assert.equal((await restored.inspect())!.dueAt,165000);
  f.setNow(164999);assert.equal(await deliverConfiguredAlarm(restored,alarm,owner),'early');
  f.setNow(165000);assert.equal(await deliverConfiguredAlarm(restored,alarm,owner),'advanced');
  assert.equal((await restored.inspect())!.dueAt,225000);
 }finally{f.db.close();}
});

for (const previousIdleMinutes of [15, 60]) test(`persisted ${previousIdleMinutes}-minute successor survives reconstruction and early delivery; only later finalization adopts two-hour idle`,async()=>{
 const f=await fixture();try{
  const completedAt=Date.parse('2026-11-04T20:00:33Z'),dueAt=completedAt+previousIdleMinutes*60_000;
  const legacy={...(await f.driver.inspect())!,revision:5,stage:'next-cycle' as const,dueAt};
  const document=JSON.stringify(legacy);
  f.db.prepare('UPDATE configured_wake_v1 SET document=? WHERE slot=1').run(document);
  const restored=new ConfiguredWakeDriver(f.storage,f.p);
  assert.equal(legacy.dueAt-completedAt,previousIdleMinutes*60_000);
  assert.deepEqual(await restored.inspect(),legacy);
  let armed=0;const alarms={setAlarm:async(at:number)=>{armed=at;}};
  f.setNow(dueAt-1);
  assert.equal(await deliverConfiguredAlarm(restored,alarms,f.owner),'early');
  assert.equal(armed,dueAt);assert.equal(f.effects(),0);
  assert.equal((f.db.prepare('SELECT document FROM configured_wake_v1 WHERE slot=1').get() as any).document,document);
  f.setNow(dueAt);await deliverConfiguredAlarm(restored,alarms,f.owner);
  assert.equal((await restored.inspect())!.dueAt,dueAt+5000);
  for(let step=0;step<4;step++){
   f.setNow((await restored.inspect())!.dueAt);await deliverConfiguredAlarm(restored,alarms,f.owner);
  }
  const finalization=(await restored.inspect())!;assert.equal(finalization.stage,'finalization');
  f.setNow(finalization.dueAt);await deliverConfiguredAlarm(restored,alarms,f.owner);
  assert.equal((await restored.inspect())!.dueAt,finalization.dueAt+120*60_000);
 }finally{f.db.close();}
});
