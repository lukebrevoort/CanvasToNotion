/** Local test-only entry point, no provider credentials or external requests. */
import { createRuntimeProfile } from '../../src/cloudflare/runtime-profile.js';
import { CompactConfiguredJournal, configuredJournalBinding, configuredTriggerId } from '../../src/cloudflare/compact-journal.js';
import { CompactConfiguredCoordinator } from '../../src/cloudflare/compact-coordinator.js';
import { DurableSqlConfiguredStorage } from '../../src/cloudflare/compact-sqlite-storage.js';
import type { DurableSqlStorage } from '../../src/cloudflare/sqlite-storage.js';
export class ConfiguredJournalFixture {
  constructor(private state:{storage:DurableSqlStorage}){}
  async fetch(request:Request){
    try{
      const body=await request.json() as any, profile=await createRuntimeProfile(body.config);
      const journal=new CompactConfiguredJournal(new DurableSqlConfiguredStorage(this.state.storage),profile);
      if(body.action==='foreign'){
        this.state.storage.sql.exec('CREATE TABLE synthetic_compact_coordinator_v2(slot INTEGER PRIMARY KEY,document TEXT)');
        this.state.storage.sql.exec('INSERT INTO synthetic_compact_coordinator_v2 VALUES(1,?)',JSON.stringify({phase:'running'}));
      }
      await journal.initialize(configuredJournalBinding(profile));
      const gate=new CompactConfiguredCoordinator(this.state.storage,profile,async ready=>{
        const j=await journal.inspect();return j.active===null && j.generation===ready.reference.journalGeneration && j.rootDigest===ready.reference.journalRootDigest && JSON.stringify(j.latestTerminal)===JSON.stringify(ready.terminal);
      });
      await gate.initialize();
      if(body.action==='initialize') await gate.importArtifact({artifactId:'CF_fixture_import',artifactDigest:'a'.repeat(64),cursorId:'CF_fixture_cursor',journalGeneration:0,journalRootDigest:'0'.repeat(64)},async()=>({receiptId:'CF_fixture_imported'}));
      if(body.action==='run'){
        const ready=(await gate.inspect()).ready!;
        await gate.run({expected:ready.reference,nextCursorId:'CF_next',triggerId:configuredTriggerId(profile,ready.reference.journalGeneration),plan:[]},async admission=>({terminal:await journal.finish(await journal.admit(admission)),receiptId:'CF_no_effect'}),context=>{
          context.storage.sql.exec('CREATE TABLE fixture_atomic(slot INTEGER PRIMARY KEY,document TEXT)');
          context.storage.sql.exec('INSERT INTO fixture_atomic VALUES(1,?)',JSON.stringify(context.ready));
          if(body.rollback)throw Error('dummy hook rollback');
        });
      }
      return Response.json({journal:await journal.inspect(),gate:await gate.inspect(),atomicPublished:this.state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='fixture_atomic'").toArray().length===1});
    }catch{return Response.json({error:'fixture refused'},{status:409});}
  }
}
export default {fetch(request:Request,env:{JOURNAL:{idFromName(name:string):unknown;get(id:unknown):{fetch(request:Request):Promise<Response>}}}){return env.JOURNAL.get(env.JOURNAL.idFromName(new URL(request.url).pathname)).fetch(request);}};
