import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { createStore } from '../src/store/core.js';
import { createRuntimeProfile } from '../src/cloudflare/runtime-profile.js';
import { CanonicalStateImporter, exportCanonicalState, canonicalTransferDigest } from '../src/cloudflare/canonical-transfer.js';
import { canonicalScenario } from './fixtures/canonical-sql-scenario.js';
import type { DurableSqlStorage } from '../src/cloudflare/sqlite-storage.js';
const config = { deploymentId:'transfer-fixture', canvasOrigin:'https://school.instructure.com',canvasUserId:123,
  assignmentsDbId:'11111111-1111-4111-8111-111111111111',assignmentsDsId:'22222222-2222-4222-8222-222222222222',coursesDbId:'33333333-3333-4333-8333-333333333333',coursesDsId:'44444444-4444-4444-8444-444444444444' };
const deps = {now:()=> '2026-01-01T00:00:00.000Z',randomUUID:()=> '11111111-1111-4111-8111-111111111111'};
function target() {
  const db = new Database(':memory:'); createStore(db,deps);
  let failSync = false, rollback = false;
  const storage: DurableSqlStorage = {
    sql:{exec(query,...values){const q=db.prepare(query);const rows=q.reader?q.all(...values):(q.run(...values),[]);return {toArray:()=>rows as any};}},
    transactionSync: cb=>db.transaction(()=>{const result=cb();if(rollback)throw Error('dummy rollback');return result;})(),
    sync:async()=>{if(failSync)throw Error('dummy durability loss');},
  };
  return {db,storage,setFailSync:()=>{failSync=true;},setRollback:()=>{rollback=true;}};
}
async function source() {
  const db = new Database(':memory:');canonicalScenario(db);
  db.prepare('INSERT INTO pending_assignment_projections VALUES(?,?,?,?,?)').run(990000002,'11111111-1111-4111-8111-111111111111',0,'["name"]',1);
  db.prepare('UPDATE sqlite_sequence SET seq=? WHERE name=?').run(900,'snapshots');
  const profile=await createRuntimeProfile(config);
  return {db,profile,...await exportCanonicalState(db,profile)};
}
test('canonical import preserves exact six-table history, pending revisions, unresolved runs and sequence high-water marks',async()=>{
  const s=await source(), t=target();try{
    const receipt=await new CanonicalStateImporter(t.storage,s.profile).import(s.document,s.digest);
    assert.equal(receipt.status,'imported-unverified');
    assert.deepEqual(await exportCanonicalState(t.db,s.profile),{document:s.document,digest:s.digest,counts:s.counts});
    assert.equal((t.db.prepare('SELECT status FROM sync_runs ORDER BY id DESC LIMIT 1').get() as any).status,'running');
    const id=t.db.prepare('INSERT INTO snapshots(assignment_id,captured_at,changed_fields,data) VALUES(?,?,?,?)').run(990000002,deps.now(),'[]','{}').lastInsertRowid;
    assert.equal(id,901);
    await assert.rejects(new CanonicalStateImporter(t.storage,s.profile).import(s.document,s.digest));
  }finally{s.db.close();t.db.close();}
});
test('wrong digest/profile, extra columns, orphan data and low sequence are refused without partial import',async()=>{
  const s=await source();try{
    const variants=[
      (d:any)=>{d.profileFingerprint='0'.repeat(64);},
      (d:any)=>{d.tables[3].rows[0].push('unexpected');},
      (d:any)=>{d.tables[3].rows[0][1]=42;},
      (d:any)=>{d.sequences[1].seq=0;},
      (d:any)=>{d.secret='fake-secret';},
      (d:any)=>{d.tables[0].rows.push(['x','y'],['x','z']);},
    ];
    for(const mutate of variants){
      const t=target();try{
        const d=JSON.parse(s.document);mutate(d);const text=JSON.stringify(d);
        await assert.rejects(new CanonicalStateImporter(t.storage,s.profile).import(text,await canonicalTransferDigest(text)));
        assert.equal((t.db.prepare('SELECT COUNT(*) n FROM courses').get() as any).n,0);
      }finally{t.db.close();}
    }
    const t=target();try{await assert.rejects(new CanonicalStateImporter(t.storage,s.profile).import(s.document,'0'.repeat(64)));}finally{t.db.close();}
  }finally{s.db.close();}
});
test('occupied canonical state or initialized runtime namespace is never overwritten',async()=>{
  const s=await source();try{
    for(const sql of ["INSERT INTO meta VALUES('existing','value')",'CREATE TABLE configured_runner_v1(slot INTEGER PRIMARY KEY)',"INSERT INTO sqlite_sequence VALUES('snapshots',100)"]){
      const t=target();try{
        t.db.exec(sql);await assert.rejects(new CanonicalStateImporter(t.storage,s.profile).import(s.document,s.digest));
        assert.equal((t.db.prepare('SELECT COUNT(*) n FROM courses').get() as any).n,0);
      }finally{t.db.close();}
    }
  }finally{s.db.close();}
});
test('transaction rollback leaves target empty; lost sync retains import evidence and poisons retries',async()=>{
  const s=await source();try{
    const a=target();try{a.setRollback();await assert.rejects(new CanonicalStateImporter(a.storage,s.profile).import(s.document,s.digest));assert.equal((a.db.prepare('SELECT COUNT(*) n FROM courses').get() as any).n,0);}finally{a.db.close();}
    const b=target();try{
      b.setFailSync();const importer=new CanonicalStateImporter(b.storage,s.profile);
      await assert.rejects(importer.import(s.document,s.digest),/durability uncertain/);
      assert.equal((b.db.prepare('SELECT COUNT(*) n FROM canonical_import_v1').get() as any).n,1);
      await assert.rejects(importer.import(s.document,s.digest));
      await assert.rejects(new CanonicalStateImporter(b.storage,s.profile).import(s.document,s.digest));
      assert.equal((await exportCanonicalState(b.db,s.profile)).digest,s.digest);
    }finally{b.db.close();}
  }finally{s.db.close();}
});
test('canonical import in real workerd survives restart with exact native SQLite parity and no provider calls',async()=>{
  const s=await source(), directory=await fs.mkdtemp(path.join(os.tmpdir(),'canonical-transfer-'));
  const bundle=await build({entryPoints:['test/fixtures/cloudflare-canonical-transfer-worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2023'});
  let outbound=0;
  const start=()=>new Miniflare({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,outboundService:()=>{outbound++;throw Error('No outbound allowed');},durableObjects:{TRANSFER:{className:'TransferFixture',useSQLite:true}},durableObjectsPersist:directory});
  let mf=start();try{
    const response=await mf.dispatchFetch('http://localhost/import',{method:'POST',body:JSON.stringify({config,document:s.document,digest:s.digest})});
    assert.equal(response.status,200,await response.clone().text());
    assert.equal((await response.json() as any).status,'imported-unverified');
    await mf.dispose();mf=start();
    const result=await mf.dispatchFetch('http://localhost/export',{method:'POST',body:JSON.stringify({config})});
    assert.deepEqual(await result.json(),{document:s.document,digest:s.digest,counts:s.counts});
    const repeat=await mf.dispatchFetch('http://localhost/import',{method:'POST',body:JSON.stringify({config,document:s.document,digest:s.digest})});
    assert.equal(repeat.status,409);assert.equal(outbound,0);
  }finally{s.db.close();await mf.dispose();await fs.rm(directory,{recursive:true,force:true});}
});

test('export rejects oversized histories before materializing their rows', async()=>{
  const s=await source();try{
    s.db.prepare('UPDATE assignments SET description_html=?').run('x'.repeat(2*1024*1024));
    let materialized=false;
    const port={
      exec:(sql:string)=>s.db.exec(sql),pragma:(sql:string)=>s.db.pragma(sql),
      transaction:(fn:any)=>s.db.transaction(fn),
      prepare:(sql:string)=>{
        const stmt=s.db.prepare(sql);
        return {get:(...args:any[])=>stmt.get(...args),run:(...args:any[])=>stmt.run(...args),all:(...args:any[])=>{if(sql.startsWith('SELECT key,value FROM meta'))materialized=true;return stmt.all(...args);}};
      },
    };
    await assert.rejects(exportCanonicalState(port,s.profile));
    assert.equal(materialized,false);
    s.db.exec('UPDATE assignments SET description_html=zeroblob(2097152)');
    await assert.rejects(exportCanonicalState(port,s.profile));
    assert.equal(materialized,false);
  }finally{s.db.close();}
});

test('import rejects aggregate UTF-8 row overflow before any canonical rows are written',async()=>{
  const s=await source(),t=target();try{
    const document=JSON.parse(s.document);
    // Neither individual string exceeds the limit; together they exceed it.
    // Character count alone would also incorrectly accept this row.
    const row=document.tables.find((table:any)=>table.name==='courses').rows[0];
    row[1]='界'.repeat(320_000);row[2]='界'.repeat(320_000);
    const encoded=JSON.stringify(document);
    await assert.rejects(new CanonicalStateImporter(t.storage,s.profile).import(encoded,await canonicalTransferDigest(encoded)),/Canonical transfer refused/);
    for(const name of ['meta','sync_runs','courses','assignments','snapshots','pending_assignment_projections'])
      assert.equal((t.db.prepare(`SELECT COUNT(*) n FROM ${name}`).get() as any).n,0);
  }finally{s.db.close();t.db.close();}
});
