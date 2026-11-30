import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeProfile } from '../src/cloudflare/runtime-profile.js';
import { CompactConfiguredJournal, CompactSyntheticJournal, configuredJournalBinding, configuredPlanDigest, configuredTriggerId, type CompactStorage, type CompactState, type CompactOperation, type CompactTransaction } from '../src/cloudflare/compact-journal.js';
const config={deploymentId:'test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444'};
class Memory implements CompactStorage {
  state?:CompactState; failAfter=false; private tail=Promise.resolve();
  transaction<T>(f:(t:CompactTransaction)=>T):Promise<T>{
    const p=this.tail.then(()=>{let state=structuredClone(this.state);const result=f({get:()=>structuredClone(state),put:s=>{state=structuredClone(s);}});this.state=state;if(this.failAfter){this.failAfter=false;throw Error('dummy ack loss');}return structuredClone(result);});
    this.tail=p.then(()=>undefined,()=>undefined);return p;
  }
}
const plan:CompactOperation[]=[{kind:'write',targetId:'CF_assignment_123',requestDigest:'a'.repeat(64)}];
async function fixture(){const p=await createRuntimeProfile(config),s=new Memory(),j=new CompactConfiguredJournal(s,p);await j.initialize(configuredJournalBinding(p));const request=(generation=0)=>({...configuredJournalBinding(p),expectedGeneration:generation,triggerId:configuredTriggerId(p,generation),plan});return {p,s,j,request};}
test('configured journal binds digest and persisted state to its issued runtime profile',async()=>{
  const {p,s,j,request}=await fixture();const h=await j.admit(request());
  assert.equal(h.planDigest,await configuredPlanDigest(p,0,plan));
  await j.execute(h,0,async()=>({receiptId:'CF_verified_receipt'}));await j.finish(h);
  assert.equal(s.state?.schemaVersion,3);assert.equal(s.state?.runtimeFingerprint,p.fingerprint);
  assert.equal((await new CompactConfiguredJournal(s,p).inspect()).generation,1);
  await assert.rejects(new CompactConfiguredJournal(s,p).admit(request()));
  const other=await createRuntimeProfile({...config,canvasUserId:124});
  await assert.rejects(new CompactConfiguredJournal(s,other).inspect());
  await assert.rejects(new CompactConfiguredJournal(s,other).initialize(configuredJournalBinding(other)));
  assert.notEqual(await configuredPlanDigest(p,0,plan),await configuredPlanDigest(other,0,plan));
  assert.throws(()=>new CompactConfiguredJournal(s,{...p}));
});
test('synthetic evidence, operations and receipts cannot enter the configured domain',async()=>{
  const {p,s,j,request}=await fixture();
  await assert.rejects(new CompactSyntheticJournal(s).inspect());
  await assert.rejects(j.admit({...request(),plan:[{...plan[0]!,targetId:'SYNTHETIC_target'}]}));
  const h=await j.admit(request());
  await assert.rejects(j.execute(h,0,async()=>({receiptId:'SYNTHETIC_receipt'})));
  assert.equal((await j.inspect()).active?.phase,'uncertain');
  const legacy=new Memory(),synthetic=new CompactSyntheticJournal(legacy);
  await synthetic.initialize({accountId:'SYNTHETIC_account',sourceId:'SYNTHETIC_source',destinationId:'SYNTHETIC_destination'});
  await assert.rejects(new CompactConfiguredJournal(legacy,p).inspect());
});
test('unknown effect and lost admission acknowledgment remain blocked across reconstruction',async()=>{
  const a=await fixture();const h=await a.j.admit(a.request());let effects=0;
  await assert.rejects(a.j.execute(h,0,async()=>{effects++;throw Error('dummy response loss');}));
  await assert.rejects(new CompactConfiguredJournal(a.s,a.p).execute(h,0,async()=>{effects++;return {receiptId:'CF_wrong_retry'};}));
  assert.equal(effects,1);
  const b=await fixture();b.s.failAfter=true;await assert.rejects(b.j.admit(b.request()));
  await assert.rejects(new CompactConfiguredJournal(b.s,b.p).admit(b.request()));
  assert.equal(b.s.state?.active?.outcomes.length,0);
});

test('configured journal and aggregate gate persist in workerd, reject mixed evidence and retain failed publication', async()=>{
  const {build}=await import('esbuild'),{Miniflare}=await import('miniflare');
  const fs=await import('node:fs/promises'),path=await import('node:path'),os=await import('node:os');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'configured-journal-'));
  const bundle=await build({entryPoints:['test/fixtures/cloudflare-configured-journal-worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2023'});
  let outbound=0;
  const start=()=>new Miniflare({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,outboundService:()=>{outbound++;throw Error('No outbound');},durableObjects:{JOURNAL:{className:'ConfiguredJournalFixture',useSQLite:true}},durableObjectsPersist:directory});
  let mf=start();
  const call=(name:string,action:string,extra={})=>mf.dispatchFetch(`http://localhost/${name}`,{method:'POST',body:JSON.stringify({config,action,...extra})});
  try{
    assert.equal((await call('normal','initialize')).status,200);
    assert.equal((await call('normal','run')).status,200);
    await mf.dispose();mf=start();
    const r=await call('normal','inspect');assert.equal(r.status,200);const state=await r.json() as any;
    assert.equal(state.journal.schemaVersion,3);assert.equal(state.journal.generation,1);assert.equal(state.gate.phase,'ready');
    assert.deepEqual(state.gate.ready.terminal,state.journal.latestTerminal);
    assert.equal((await call('normal','inspect',{config:{...config,canvasUserId:124}})).status,409);
    assert.equal((await call('mixed','foreign')).status,409);
    assert.equal((await call('rollback','initialize')).status,200);
    assert.equal((await call('rollback','run',{rollback:true})).status,409);
    await mf.dispose();mf=start();
    const failed=await (await call('rollback','inspect')).json() as any;
    assert.equal(failed.gate.phase,'running');assert.equal(failed.journal.generation,1);assert.equal(failed.atomicPublished,false);
    assert.equal((await call('rollback','run')).status,409);assert.equal(outbound,0);
  }finally{await mf.dispose();await fs.rm(directory,{recursive:true,force:true});}
});
