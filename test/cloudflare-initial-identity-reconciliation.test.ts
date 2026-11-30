import test from 'node:test';
import {ConfiguredCanonicalCycle} from '../src/cloudflare/canonical-cycle.js';
import {reconcileInitialIdentity} from '../src/cloudflare/initial-identity-reconciliation.js';
import assert from 'node:assert/strict';
import {historicalFixture} from './fixtures/historical-disposition-fixture.js';
import {exportCanonicalState} from '../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../src/cloudflare/configured-runtime.js';
import {prepareInitialIdentityRecoveryPlan} from '../src/cloudflare/initial-identity-recovery-plan.js';
import {executeInitialIdentityProbe,executeCorrectedInitialIdentityProbe,inspectCorrectedInitialIdentityProbe,inspectInitialIdentityProbe,type InitialIdentityProbeStorage} from '../src/cloudflare/initial-identity-probe.js';
async function fixture(){
 const f=await historicalFixture({initialize:true}),initialized=await exportCanonicalState(f.db,f.profile);
 f.kv.set('private-provisioning-claim-v1',{nonce:'b'.repeat(64),digest:f.snapshot.digest,phase:'complete',initializedDigest:initialized.digest});
 f.kv.set('private-activation-claim-v1',{nonce:'c'.repeat(64),digest:f.snapshot.digest,phase:'claimed'});
 const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(f.storage,f.profile,key,'v1');
 const runtime=new ConfiguredSyncRuntime(f.storage,f.profile,{now:()=>new Date(f.now).toISOString(),randomUUID:()=>crypto.randomUUID()},auth,{fetch:async()=>{throw Error('original unknown');},requestBudget:50,operationTimeoutMs:20000},()=>f.now);
 await assert.rejects(runtime.alarm({setAlarm:async()=>{}}));
 let tail=Promise.resolve();
 const storage=Object.assign(f.storage,{transaction<T>(action:(txn:any)=>Promise<T>){const result=tail.then(()=>action(f.storage));tail=result.then(()=>{},()=>{});return result;}}) as InitialIdentityProbeStorage;
 const context={objectId:'a'.repeat(64),snapshotDigest:f.snapshot.digest,cutoverReference:f.plan.cutoverReference,historicalDisposition:f.plan,keyVersion:'v1'};
 const plan=await prepareInitialIdentityRecoveryPlan(storage,f.profile,context);
 return {...f,storage,context,auth,plan};
}
const hash=async(x:unknown)=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(x)))).toString('hex');
async function ready(){const f=await fixture();
 const old={version:1,phase:'recorded',plan:f.plan,result:{identityMatches:false,httpStatus:403,diagnostic:{requestsUsed:1,requestsCompleted:1,requestsActive:0,unresolved:true,firstFailure:{code:'response',operationKind:'read',httpStatusClass:4}}}};
 const corrected={version:1,phase:'recorded',plan:f.plan,requestPolicy:'canvas-user-agent-v1',predecessorDigest:await hash(old),result:{identityMatches:true,httpStatus:200,diagnostic:{requestsUsed:1,requestsCompleted:1,requestsActive:0,unresolved:false,firstFailure:null}}};
 f.kv.set('initial-identity-probe-v1',old);f.kv.set('initial-identity-user-agent-probe-v1',corrected);
 return {...f,input:{planDigest:f.plan.planDigest,correctiveProbeDigest:await hash(corrected),authorizationReference:'CF_test_reconcile',now:f.now},old,corrected};
}
const raw=(f:any,t:string)=>JSON.parse(f.db.prepare(`SELECT document FROM ${t}`).get().document);
test('authority expiry at the final synchronous boundary leaves all evidence unchanged and creates no audit',async()=>{
 const f=await ready();try{
  const tables=f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {name:string}[];
  const dump=()=>JSON.stringify(tables.map(({name})=>[name,f.db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()]));
  const before=dump(),kv=JSON.stringify([...f.kv]);let checked=0;
  await assert.rejects(reconcileInitialIdentity(f.storage,f.profile,f.context,{...f.input,assertAuthorized:()=>{checked++;throw Error('expired authority');}}));
  assert.equal(checked,1);assert.equal(dump(),before);assert.equal(JSON.stringify([...f.kv]),kv);
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='initial_identity_reconciliation_v1'").get(),undefined);
 }finally{f.close();}
});
test('reconciliation preserves unresolved evidence, fences old source and resumes real runtime at courses without another identity request',async()=>{
 const f=await ready();try{
 const canonical=await exportCanonicalState(f.db,f.profile),oldRaw=raw(f,'configured_canonical_cycle_v1');
 const proof=await reconcileInitialIdentity(f.storage,f.profile,f.context,f.input);
 assert.equal(proof.originalOutcome,'unresolved');assert.equal(proof.sourceRevision,3);
 assert.deepEqual(await exportCanonicalState(f.db,f.profile),canonical);
 assert.deepEqual(raw(f,'configured_compact_journal_v3').latestTerminal.resolution,{kind:'initial-identity-read-reconciled',auditDigest:proof.auditDigest});
 assert.equal(raw(f,'configured_compact_journal_v3').generation,1);
 assert.deepEqual(JSON.parse((f.db.prepare("SELECT document FROM initial_identity_reconciliation_v1 WHERE name='configured_canonical_cycle_v1'").get() as any).document),oldRaw);
 assert.equal(raw(f,'configured_canonical_cycle_v1').phase,'courses');
 assert.equal(raw(f,'configured_canonical_cycle_v1').userId,f.profile.canvasUserId);
 assert.equal((await f.storage.get<any>('initial-identity-probe-v1')).result.httpStatus,403);
 await assert.rejects(reconcileInitialIdentity(f.storage,f.profile,f.context,f.input));
 const source=new ConfiguredCanonicalCycle(f.storage,{now:()=>new Date(f.now).toISOString(),randomUUID:()=>crypto.randomUUID()},f.profile);
 await assert.rejects(source.step({cycleId:'CF_cycle_0',revision:1}));
 f.restart();await f.advance();
 assert.deepEqual(f.network.calls,[{path:'/api/v1/courses',method:'GET'}]);
 assert.ok(raw(f,'configured_runtime_v1').revision>1);
 assert.equal(raw(f,'configured_compact_coordinator_v3').phase,'ready');
 }finally{f.close();}
});
test('reconciliation refuses mismatched probe, refresh and Notion intents without audit or state writes',async()=>{
 for(const mode of ['failed','wrongidentity','plan','refresh','notion','canonical']){const f=await ready();try{
 if(mode==='failed')f.corrected.result.diagnostic.unresolved=true;
 if(mode==='wrongidentity')f.corrected.result.identityMatches=false;
 if(mode==='plan')f.input.planDigest='f'.repeat(64);
 if(mode==='refresh'||mode==='notion'){const j=raw(f,'configured_compact_journal_v3');if(mode==='refresh')j.active.plan[0].kind='refresh';else j.active.plan[0].targetId='CF_projection';f.db.prepare('UPDATE configured_compact_journal_v3 SET document=?').run(JSON.stringify(j));}
 if(mode==='canonical')f.db.prepare("UPDATE meta SET value='drift' WHERE key='preserved'").run();
 const before=raw(f,'configured_runtime_v1');await assert.rejects(reconcileInitialIdentity(f.storage,f.profile,f.context,f.input));
 assert.deepEqual(raw(f,'configured_runtime_v1'),before);assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='initial_identity_reconciliation_v1'").get(),undefined);
 }finally{f.close();}}
});
test('SQL fault rolls back audit and all checkpoints; failed durability acknowledgment keeps committed audit and rejects replay',async()=>{
 for(const mode of ['sql','sync']){const f=await ready();try{
 const before=raw(f,'configured_runtime_v1');const originalExec=f.storage.sql.exec.bind(f.storage.sql);
 if(mode==='sql')f.storage.sql.exec=(q,...values)=>{if(q.startsWith('UPDATE configured_compact_coordinator_v3'))throw Error('synthetic SQL fault');return originalExec(q,...values);};else f.failSync();
 await assert.rejects(reconcileInitialIdentity(f.storage,f.profile,f.context,f.input));
 if(mode==='sql'){assert.deepEqual(raw(f,'configured_runtime_v1'),before);assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='initial_identity_reconciliation_v1'").get(),undefined);}
 else{assert.equal(raw(f,'configured_runtime_v1').revision,1);assert.ok(f.db.prepare("SELECT name FROM sqlite_master WHERE name='initial_identity_reconciliation_v1'").get());await assert.rejects(reconcileInitialIdentity(f.storage,f.profile,f.context,f.input));}
 }finally{f.close();}}
});
