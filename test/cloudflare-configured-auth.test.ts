import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {CompactConfiguredJournal,configuredJournalBinding,configuredTriggerId,type CompactOperation} from '../src/cloudflare/compact-journal.js';
import {DurableSqlConfiguredStorage} from '../src/cloudflare/compact-sqlite-storage.js';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import type {DurableSqlStorage} from '../src/cloudflare/sqlite-storage.js';
import {createCanvasProvider} from '../src/cloudflare/providers.js';
const config={deploymentId:'auth',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444'};
const creds={canvasAccessToken:'fake-canvas',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:200000,notionAccessToken:'fake-notion'};
async function fixture(){
  const db=new Database(':memory:');let syncFail=()=>false;
  const storage:DurableSqlStorage={sql:{exec(q,...v){const s=db.prepare(q),r=s.reader?s.all(...v):(s.run(...v),[]);return {toArray:()=>r as any};}},transactionSync:f=>db.transaction(f)(),sync:async()=>{if(syncFail())throw Error('dummy ack loss');}};
  const profile=await createRuntimeProfile(config),key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
  const owner=new ConfiguredCredentialOwner(storage,profile,key,'key-v1'),journal=new CompactConfiguredJournal(new DurableSqlConfiguredStorage(storage),profile);
  await journal.initialize(configuredJournalBinding(profile));await owner.initialize(creds);
  const admit=async(plan:CompactOperation[])=>{const generation=(await journal.inspect()).generation;return journal.admit({...configuredJournalBinding(profile),expectedGeneration:generation,triggerId:configuredTriggerId(profile,generation),plan});};
  return {db,storage,profile,key,owner,journal,admit,setSyncFail:(f:()=>boolean)=>{syncFail=f;}};
}
test('configured credentials remain encrypted and separate through refresh, restart and operation-owned use',async()=>{
  const f=await fixture();try{
    const h=await f.admit([await f.owner.refreshPlan(0)]);let calls=0;
    const receipt=await f.owner.refresh(f.journal,h,0,0,{now:()=>100000,fetch:async(url,init)=>{
      assert.equal(new Headers(init?.headers).get("user-agent"),"CanvasToNotion/2.0 (Cloudflare Worker)");
      calls++;assert.equal(String(url),config.canvasOrigin+'/login/oauth2/token');
      const body=JSON.parse(String(init?.body));assert.equal(body.refresh_token,'fake-refresh');assert.equal(body.client_secret,'fake-secret');assert.equal(JSON.stringify(body).includes('fake-notion'),false);
      return Response.json({access_token:'fake-refreshed',expires_in:3600,token_type:'Bearer'});
    }});
    assert.equal(calls,1);assert.equal(receipt.receiptId,'CF_auth_generation_1');await f.journal.finish(h);
    const restored=new ConfiguredCredentialOwner(f.storage,f.profile,f.key,'key-v1');assert.equal((await restored.inspect()).generation,1);
    for(const provider of ['canvas','notion'] as const){
      const handle=await f.admit([{kind:'write',targetId:`CF_${provider}`,requestDigest:'a'.repeat(64)}]);
      await restored.withCredential(f.journal,handle,0,1,provider,()=>100000,1000,async token=>{assert.equal(token,provider==='canvas'?'fake-refreshed':'fake-notion');return {receiptId:'CF_verified'};});
      await f.journal.finish(handle);
    }
    const stored=JSON.stringify(f.db.prepare('SELECT * FROM configured_credentials_v1').all());
    for(const secret of ['fake-canvas','fake-refresh','fake-refreshed','fake-secret','fake-notion'])assert.equal(stored.includes(secret),false);
    await assert.rejects(restored.initialize(creds));
    // Refresh response omitted a replacement refresh token; the original remains.
    const next=await f.admit([await restored.refreshPlan(1)]);
    await restored.refresh(f.journal,next,0,1,{now:()=>100000,fetch:async(_,init)=>{assert.equal(JSON.parse(String(init?.body)).refresh_token,'fake-refresh');return Response.json({access_token:'fake-next',expires_in:3600});}});
  }finally{f.db.close();}
});
test('unknown refresh leaves durable refreshing state and blocks recovered owners without another HTTP call',async()=>{
  const f=await fixture();try{
    const h=await f.admit([await f.owner.refreshPlan(0)]);let calls=0;
    await assert.rejects(f.owner.refresh(f.journal,h,0,0,{now:()=>100000,fetch:async()=>{calls++;throw Error('fake lost response');}}));
    assert.equal((await f.owner.inspect()).phase,'refreshing');
    const restored=new ConfiguredCredentialOwner(f.storage,f.profile,f.key,'key-v1');
    await assert.rejects(restored.refresh(f.journal,h,0,0,{now:()=>100000,fetch:async()=>{calls++;return Response.json({});}}));
    assert.equal(calls,1);assert.equal((await f.journal.inspect()).active?.phase,'uncertain');
  }finally{f.db.close();}
});
test('expired Canvas token never auto-refreshes and auth generation/profile/key drift blocks use',async()=>{
  const f=await fixture();try{
    const h=await f.admit([{kind:'write',targetId:'CF_canvas',requestDigest:'a'.repeat(64)}]);let calls=0;
    await assert.rejects(f.owner.withCredential(f.journal,h,0,0,'canvas',()=>199500,1000,async()=>{calls++;return {receiptId:'CF_wrong'};}));
    await assert.rejects(f.owner.withCredential(f.journal,h,0,1,'notion',()=>100000,1000,async()=>{calls++;return {receiptId:'CF_wrong'};}));
    const badKey=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(9),'AES-GCM',false,['encrypt','decrypt']);
    await assert.rejects(new ConfiguredCredentialOwner(f.storage,f.profile,badKey,'key-v1').withCredential(f.journal,h,0,0,'notion',()=>100000,1000,async()=>{calls++;return {receiptId:'CF_wrong'};}));
    const other=await createRuntimeProfile({...config,canvasUserId:124});await assert.rejects(new ConfiguredCredentialOwner(f.storage,other,f.key,'key-v1').inspect());
    assert.equal(calls,0);assert.equal((await f.journal.inspect()).active?.outcomes.length,0);
  }finally{f.db.close();}
});
test('credential persistence acknowledgment loss retains version but journal cannot acknowledge or replay',async()=>{
  const f=await fixture();try{
    const h=await f.admit([await f.owner.refreshPlan(0)]);
    f.setSyncFail(()=>{const row=f.db.prepare('SELECT document FROM configured_credentials_v1').get() as any;return JSON.parse(row.document).generation===1;});
    await assert.rejects(f.owner.refresh(f.journal,h,0,0,{now:()=>100000,fetch:async()=>Response.json({access_token:'fake-new',expires_in:3600})}));
    assert.equal(JSON.parse((f.db.prepare('SELECT document FROM configured_credentials_v1').get() as any).document).generation,1);
    const journalState=JSON.parse((f.db.prepare('SELECT document FROM configured_compact_journal_v3').get() as any).document);
    assert.equal(journalState.active.phase,'uncertain');
    await assert.rejects(f.owner.inspect());
  }finally{f.db.close();}
});

test('dispatch-time expiration is rechecked after preflight and never releases a token',async()=>{
  const f=await fixture();try{
    const h=await f.admit([{kind:'write',targetId:'CF_canvas',requestDigest:'a'.repeat(64)}]);let clocks=0,uses=0;
    await assert.rejects(f.owner.withCredential(f.journal,h,0,0,'canvas',()=>++clocks===1?100000:199500,1000,async()=>{uses++;return {receiptId:'CF_wrong'};}));
    assert.equal(uses,0);assert.equal(clocks,2);assert.equal((await f.journal.inspect()).active?.phase,'uncertain');
  }finally{f.db.close();}
});
test('failed refreshing durability dispatches no HTTP and a persisted token without journal receipt cannot be reused',async()=>{
  for(const phase of ['refreshing','new-token']){
    const f=await fixture();try{
      const h=await f.admit([await f.owner.refreshPlan(0)]);let calls=0;
      f.setSyncFail(()=>{const row=JSON.parse((f.db.prepare('SELECT document FROM configured_credentials_v1').get() as any).document);return phase==='refreshing'?row.phase==='refreshing':row.generation===1;});
      await assert.rejects(f.owner.refresh(f.journal,h,0,0,{now:()=>100000,fetch:async()=>{calls++;return Response.json({access_token:'fake-next',expires_in:3600});}}));
      assert.equal(calls,phase==='refreshing'?0:1);
      f.setSyncFail(()=>false);
      const owner=new ConfiguredCredentialOwner(f.storage,f.profile,f.key,'key-v1'),journal=new CompactConfiguredJournal(new DurableSqlConfiguredStorage(f.storage),f.profile);
      let uses=0;
      await assert.rejects(owner.withCredential(journal,h,0,phase==='new-token'?1:0,'notion',()=>100000,1000,async()=>{uses++;return {receiptId:'CF_wrong'};}));
      await assert.rejects(journal.admit({...configuredJournalBinding(f.profile),expectedGeneration:0,triggerId:configuredTriggerId(f.profile,0),plan:[await owner.refreshPlan(phase==='new-token'?1:0)]}));
      assert.equal(uses,0);
    }finally{f.db.close();}
  }
});

test('absent expires_in uses bounded local horizon across restart and retains existing refresh grant',async()=>{
 const f=await fixture();try{
  const h=await f.admit([await f.owner.refreshPlan(0)]);
  await f.owner.refresh(f.journal,h,0,0,{now:()=>100000,fetch:async()=>Response.json({access_token:'fake-no-expiry',token_type:'Bearer'})});await f.journal.finish(h);
  const owner=new ConfiguredCredentialOwner(f.storage,f.profile,f.key,'key-v1');
  assert.equal(await owner.canvasNeedsRefresh(100000,1000),false);
  assert.equal(await owner.canvasNeedsRefresh(3699001,1000),true);
  const use=await f.admit([{kind:'write',targetId:'CF_identity',requestDigest:'a'.repeat(64)}]);
  let identityCalls=0;
  await assert.rejects(owner.withCredential(f.journal,use,0,1,'canvas',()=>100000,1000,async token=>{
   assert.equal(token,'fake-no-expiry');
   const provider=createCanvasProvider(f.profile,{canvasAccessToken:token},{fetch:async()=>{identityCalls++;return Response.json({id:124});},requestBudget:2,operationTimeoutMs:20000});
   await provider.self();return {receiptId:'CF_should_not_acknowledge'};
  }));
  assert.equal(identityCalls,1);assert.equal((await f.journal.inspect()).active?.phase,'uncertain');
  // Inspect retention via a separate admitted refresh on a fresh fixture: no
  // retry of the intentionally uncertain identity operation above.
 }finally{f.db.close();}
 const g=await fixture();try{
  const h=await g.admit([await g.owner.refreshPlan(0)]);
  await g.owner.refresh(g.journal,h,0,0,{now:()=>100000,fetch:async()=>Response.json({access_token:'fake-no-expiry',token_type:'Bearer'})});await g.journal.finish(h);
  const next=await g.admit([await g.owner.refreshPlan(1)]);
  await g.owner.refresh(g.journal,next,0,1,{now:()=>3700000,fetch:async(_,init)=>{
   assert.equal(JSON.parse(String(init?.body)).refresh_token,'fake-refresh');return Response.json({access_token:'fake-next',expires_in:120});
  }});
  assert.equal(await g.owner.canvasNeedsRefresh(3819001,1000),true);
 }finally{g.db.close();}
});
test('present invalid expiry never receives missing-expiry fallback and leaves uncertain refresh fenced',async()=>{
 for(const expires_in of [null,0,-1,1.5,86401,'3600',false]){const f=await fixture();try{
  const h=await f.admit([await f.owner.refreshPlan(0)]);let calls=0;
  await assert.rejects(f.owner.refresh(f.journal,h,0,0,{now:()=>100000,fetch:async()=>{calls++;return Response.json({access_token:'fake-response',token_type:'Bearer',expires_in});}}));
  assert.equal(calls,1);assert.equal((await f.owner.inspect()).phase,'refreshing');assert.equal((await f.journal.inspect()).active?.phase,'uncertain');
  const restored=new ConfiguredCredentialOwner(f.storage,f.profile,f.key,'key-v1');
  await assert.rejects(restored.refresh(f.journal,h,0,0,{now:()=>100000,fetch:async()=>{calls++;return Response.json({access_token:'fake-retry'});}}));assert.equal(calls,1);
 }finally{f.db.close();}}
});

test('course read-only recovery refuses forged capabilities without provider traffic or credential mutation',async()=>{
 const f=await fixture();try{
  const before=f.db.prepare('SELECT * FROM configured_credentials_v1').all();let calls=0;
  await assert.rejects(f.owner.recoverCourseReadOnly({generation:0,course:{canvas_id:7}},{now:()=>100000,fetch:async()=>{calls++;return Response.json({});}}));
  assert.equal(calls,0);assert.deepEqual(f.db.prepare('SELECT * FROM configured_credentials_v1').all(),before);
 }finally{f.db.close();}
});

test('new assignment read-only proof rejects forged authority before any provider access',async()=>{
 const f=await fixture();try{let calls=0;const before=f.db.prepare('SELECT * FROM configured_credentials_v1').all();
 await assert.rejects(f.owner.recoverNewAssignmentReadOnly({generation:0,row:{canvas_id:42},pending:{assignment_id:42,is_new:1}},{now:()=>100000,fetch:async()=>{calls++;return Response.json({});}}));
 assert.equal(calls,0);assert.deepEqual(f.db.prepare('SELECT * FROM configured_credentials_v1').all(),before);
 }finally{f.db.close();}
});
