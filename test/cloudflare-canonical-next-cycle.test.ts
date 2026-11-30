import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { SyntheticCanonicalNextCycle, CanonicalNextCycleError } from '../src/cloudflare/canonical-next-cycle.js';
import { SyntheticCanonicalCycle } from '../src/cloudflare/canonical-cycle.js';
import type { DurableSqlStorage } from '../src/cloudflare/sqlite-storage.js';
const deps = {now:()=> '2026-11-04T00:00:00.000Z',randomUUID:()=> '00000000-0000-4000-8000-000000000001'};
function fixture() {
  const db = new Database(':memory:');
  const storage: DurableSqlStorage = {sql:{exec(sql,...bindings){
    if(sql.trim().startsWith('CREATE TABLE') && sql.split(';').filter(s=>s.trim()).length>1){db.exec(sql);return {toArray:()=>[]};}
    const s=db.prepare(sql), rows=s.reader?s.all(...bindings):(s.run(...bindings),[]); return {toArray:()=>rows as any};
  }},transactionSync:cb=>db.transaction(cb)(),sync:async()=>{}};
  return {db,storage,next:new SyntheticCanonicalNextCycle(storage,deps)};
}
const input = {syntheticOnly:true as const,cycleId:'SYNTHETIC_next',expectedGeneration:1,authGeneration:0};
test('next-cycle rejects malformed admission fields before reading or changing storage',async()=>{
  const f=fixture();try {
    for (const patch of [{syntheticOnly:false},{cycleId:'real-cycle'},{cycleId:'SYNTHETIC_'},{expectedGeneration:0},{expectedGeneration:1.5},{authGeneration:-1},{full:'yes'}]) {
      await assert.rejects(f.next.prepare({...input,...patch} as any),e=>e instanceof CanonicalNextCycleError && e.code==='invalid');
    }
    assert.deepEqual(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(),[]);
  } finally {f.db.close();}
});
test('next-cycle cannot promote a missing or source-ready cycle',async()=>{
  const f=fixture();try {
    await assert.rejects(f.next.prepare(input),e=>e instanceof CanonicalNextCycleError && e.code==='source');
    await new SyntheticCanonicalCycle(f.storage,deps).initialize({syntheticOnly:true,cycleId:'SYNTHETIC_old'});
    const before=f.db.serialize();
    await assert.rejects(f.next.prepare(input),e=>e instanceof CanonicalNextCycleError && e.code==='source');
    assert.deepEqual(f.db.serialize(),before);
  } finally {f.db.close();}
});
test('next-cycle proof-shaped objects never authorize cleanup, even with a same-storage context',()=>{
  const f=fixture();try {
    for (const proof of [{}, {diagnostics:{...input},admission:{},receiptId:'SYNTHETIC_fake'}]) {
      assert.throws(()=>f.next.commit(proof as any,{storage:f.storage,ready:{} as any}),e=>e instanceof CanonicalNextCycleError && e.code==='unissued');
    }
    assert.deepEqual(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(),[]);
  } finally {f.db.close();}
});
test('next-cycle module bundles for workers without Node or production client imports',async()=>{
  const result=await build({entryPoints:['src/cloudflare/canonical-next-cycle.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2023',metafile:true});
  assert.equal(Object.keys(result.metafile!.inputs).some(p=>/node_modules|src\/(?:config|store\/db)/.test(p)),false);
});

test('next-cycle revalidates source and successful run after the initial inspect await gap',async()=>{
  for(const target of ['source','run']) {
    const f=fixture();
    const original=SyntheticCanonicalCycle.prototype.inspect;
    try {
      const initial=await new SyntheticCanonicalCycle(f.storage,deps).initialize({syntheticOnly:true,cycleId:'SYNTHETIC_old'});
      const terminal={generation:0,triggerId:'SYNTHETIC_generation_0',planDigest:'a'.repeat(64),receiptDigest:'b'.repeat(64),rootDigest:'c'.repeat(64)};
      const ready={reference:{artifactId:'SYNTHETIC_artifact',artifactDigest:'d'.repeat(64),cursorId:'SYNTHETIC_cursor',journalGeneration:1,journalRootDigest:terminal.rootDigest},terminal,receiptId:'SYNTHETIC_receipt'};
      const finalized={...initial,userId:990000001,phase:'finalized',status:'finalized',revision:1,finalization:{sourceRevision:0,finishedAt:deps.now(),changesPushed:0,deferred:0,coverageReference:{cycleId:initial.cycleId,revision:0,runId:initial.runId,count:0,checksum:'e'.repeat(64),coverageId:'SYNTHETIC_coverage'},courseArtifactReference:{artifactId:'SYNTHETIC_courses',artifactDigest:'f'.repeat(64)},ready}};
      f.db.prepare('UPDATE synthetic_canonical_cycle_v1 SET document=? WHERE slot=1').run(JSON.stringify(finalized));
      f.db.prepare("UPDATE sync_runs SET status='ok', finished_at=?, courses_seen=0, assignments_seen=0, changes_pushed=0, error=NULL WHERE id=?").run(deps.now(),initial.runId);
      for(const table of ['synthetic_canonical_coverage_outcomes_v1','synthetic_canonical_coverage_entries_v1','synthetic_canonical_coverage_v1','synthetic_canonical_course_projection_v1','synthetic_canonical_course_artifact_v1','synthetic_canonical_projection_v1','synthetic_auth_state']) f.db.exec(`CREATE TABLE ${table}(slot INTEGER PRIMARY KEY,document TEXT NOT NULL)`);
      f.db.exec('CREATE TABLE synthetic_compact_coordinator_v2(slot INTEGER PRIMARY KEY,document TEXT NOT NULL)');
      f.db.prepare('INSERT INTO synthetic_compact_coordinator_v2 VALUES(1,?)').run(JSON.stringify({phase:'ready',active:null,generation:1,ready}));
      let calls=0;
      SyntheticCanonicalCycle.prototype.inspect=async function(){
        const result=await original.call(this);
        if(++calls===1){
          if(target==='run')f.db.prepare('UPDATE sync_runs SET changes_pushed=1 WHERE id=?').run(initial.runId);
          else f.db.prepare('UPDATE synthetic_canonical_cycle_v1 SET document=? WHERE slot=1').run(JSON.stringify({...finalized,full:true}));
        }
        return result;
      };
      await assert.rejects(f.next.prepare(input),target==='run'?/Synthetic canonical cycle: invalid/:e=>e instanceof CanonicalNextCycleError && e.code==='stale');
      assert.equal(calls,target==='run'?1:2);
      assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM sync_runs').get() as any).n,1);
      assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='synthetic_canonical_cycle_archive_v1'").get(),undefined);
    } finally {SyntheticCanonicalCycle.prototype.inspect=original;f.db.close();}
  }
});
