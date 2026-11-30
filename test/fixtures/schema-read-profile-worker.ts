/** LOCAL SYNTHETIC PROFILER ONLY. Never deploy or bind to production storage. */
import {ConfiguredSyncRuntime,ConfiguredCredentialOwner,createStore,exportCanonicalState,createRuntimeProfile,createDurableSqlDatabase} from './schema-read-profile-core.js';
import {ConfiguredCanvasSyncObject} from '../../src/cloudflare/configured-worker.js';
import {configuredHttp} from './schema-read-profile-http.js';
class WrappedFixtureOwner extends ConfiguredCanvasSyncObject {storageForTest(){return this.ctx.storage;}}
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
export class SqlProfileFixture {
 constructor(private state:any){}
 private now=Date.parse('2026-11-04T19:00:00Z');private fixtureUuid=900000;private runtime:any;private profile:any;private key:any;private deps:any;private storage:any;private http:any;
 private originalRun43='null';private records:any[]=[];private stage='setup';private captured=false;private alarmWrites=0;private variant='baseline';
 private query(q:string,args:any[]){
  const sql=q.trim().replace(/\s+/g,' ');
  const c=this.state.storage.sql.exec(q,...args);if(this.captured)this.records.push({q:sql,executed:sql,stage:this.stage,c});return c;
 }
 private metrics(){const byQuery:any={},byStage:any={};let reads=0,writes=0;
  for(const r of this.records){const read=r.c.rowsRead,write=r.c.rowsWritten;if(typeof read!=='number'||typeof write!=='number')throw Error('workerd row metrics unavailable');reads+=read;writes+=write;
   const q=byQuery[r.q]??={query:r.q,executed:r.executed,calls:0,rowsRead:0,rowsWritten:0};q.calls++;q.rowsRead+=read;q.rowsWritten+=write;
   const s=byStage[r.stage]??={stage:r.stage,calls:0,rowsRead:0,rowsWritten:0};s.calls++;s.rowsRead+=read;s.rowsWritten+=write;
  }
  return {variant:this.variant,statements:this.records.length,sqlRowsRead:reads,sqlRowsWritten:writes,simulatedAlarmWrites:this.alarmWrites,byQuery:Object.values(byQuery).sort((a:any,b:any)=>b.rowsRead-a.rowsRead),byStage:Object.values(byStage)};
 }
 private raw(table:string){return JSON.parse(this.state.storage.sql.exec(`SELECT document FROM ${table} WHERE slot=1`).toArray()[0].document);}
 async fetch(request:Request){try{const url=new URL(request.url),action=url.pathname;
  if(action==='/initialize'){
   const size=Number(url.searchParams.get('assignments')??66),courses=Number(url.searchParams.get('courses')??8),history=Number(url.searchParams.get('history')??44),extras=Number(url.searchParams.get('extras')??3);this.variant=url.searchParams.get('variant')??'baseline';
   if(!['baseline','schema_pragma'].includes(this.variant)||![1,10,66,100].includes(size)||![1,4,8].includes(courses)||![0,44,1000].includes(history)||extras<0||extras>10)throw Error('Invalid fixture size');
   this.storage={sql:{exec:(q:string,...args:any[])=>this.query(q,args)},transactionSync:(f:()=>any)=>this.state.storage.transactionSync(f),sync:()=>this.state.storage.sync()};
   this.profile=await createRuntimeProfile({deploymentId:'read-profile-fixture',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)});
   this.deps={now:()=>new Date(this.now).toISOString(),randomUUID:()=>id(this.fixtureUuid++)};const db=createDurableSqlDatabase(this.storage);createStore(db,this.deps,{prunedAt:true});
   for(let n=1;n<=history;n++){const start=new Date(this.now-(history-n+2)*600000).toISOString(),finish=new Date(Date.parse(start)+300000).toISOString();db.prepare('INSERT INTO sync_runs(id,started_at,finished_at,status,courses_seen,assignments_seen,changes_pushed,error) VALUES(?,?,?,?,?,?,?,?)').run(n,start,n===43?null:finish,n===43?'running':'ok',null,null,null,null);}
   this.originalRun43=JSON.stringify(db.prepare('SELECT * FROM sync_runs WHERE id=43').get()??null);
   const snapshot=await exportCanonicalState(db,this.profile);db.exec('CREATE TABLE canonical_import_v1(slot INTEGER PRIMARY KEY,document TEXT NOT NULL)');db.prepare('INSERT INTO canonical_import_v1 VALUES(1,?)').run(JSON.stringify({schemaVersion:1,profileFingerprint:this.profile.fingerprint,digest:snapshot.digest,counts:snapshot.counts,status:'imported-unverified'}));
   this.key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);const auth=new ConfiguredCredentialOwner(this.storage,this.profile,this.key,'fixture-v1');
   await auth.initialize({canvasAccessToken:'fake-canvas',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:this.now+86400000,notionAccessToken:'fake-notion'});
   this.http=configuredHttp(this.profile,url.searchParams.get('mode')??'normal',size,courses);this.runtime=new ConfiguredSyncRuntime(this.storage,this.profile,this.deps,auth,{fetch:this.http.fetch,requestBudget:50,operationTimeoutMs:20000},()=>this.now);
   const cutoverReference='CF_profile_fixture';const disposition=history>=44?{version:1,profileFingerprint:this.profile.fingerprint,snapshotDigest:snapshot.digest,cutoverReference,decision:'exclude-exact-imported-history-from-new-writer',decidedAt:new Date(this.now).toISOString(),authorizationReference:'CF_synthetic_authorization',notionCredentialRevocationReference:'CF_synthetic_revocation',oldExecutorTermination:'unproven',oldRemoteEffects:'unresolved',residualCanvasAccess:'accepted-unproven',originalRuns:db.prepare('SELECT * FROM sync_runs WHERE id=43').all()}:undefined;
   await this.runtime.initialize(snapshot.digest,cutoverReference,disposition);
   for(let i=0;i<extras;i++)db.exec(`CREATE TABLE configured_fixture_audit_${i}(document TEXT)`);
   for(let i=0;i<Number(url.searchParams.get('indexes')??0);i++)db.exec(`CREATE INDEX fixture_audit_index_${i} ON configured_fixture_audit_${i%extras}(document)`);
   if(this.variant==='schema_pragma'){this.storage=new WrappedFixtureOwner({storage:this.storage},{}).storageForTest();const measuredAuth=new ConfiguredCredentialOwner(this.storage,this.profile,this.key,'fixture-v1');this.runtime=new ConfiguredSyncRuntime(this.storage,this.profile,this.deps,measuredAuth,{fetch:this.http.fetch,requestBudget:50,operationTimeoutMs:20000},()=>this.now);}
   const indexBuild=null;
   return Response.json({initialized:true,size,courses,history,extras,indexBuild,tables:this.state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table'").toArray().length});
  }
  if(action==='/add-unclassified'){this.state.storage.sql.exec("UPDATE sync_runs SET status='running',finished_at=NULL WHERE id=44");return Response.json({changed:true});}
  if(action==='/prepare-pending-drift'){let steps=0;while(this.raw('configured_runtime_v1').stage!=='assignment'){if(++steps>600)throw Error('bound');this.now=this.raw('configured_wake_v1').dueAt;await this.runtime.alarm({setAlarm:async()=>{}});}this.state.storage.sql.exec("UPDATE pending_assignment_projections SET revision='SYNTHETIC_newer_revision'");return Response.json({providerCalls:this.http.calls.length});}
  if(action==='/add-foreign'){this.state.storage.sql.exec('CREATE TABLE synthetic_fresh_foreign(x INTEGER)');return Response.json({added:true});}
  if(action==='/restart-runtime'){const auth=new ConfiguredCredentialOwner(this.storage,this.profile,this.key,'fixture-v1');this.runtime=new ConfiguredSyncRuntime(this.storage,this.profile,this.deps,auth,{fetch:this.http.fetch,requestBudget:50,operationTimeoutMs:20000},()=>this.now);return Response.json({freshRuntimeAndAuth:true});}
  if(action==='/resume-attempt'){const before=this.http.calls.length;let refused=false;try{await this.runtime.alarm({setAlarm:async()=>{this.alarmWrites++;}});}catch{refused=true;}return Response.json({refused,addedProviderCalls:this.http.calls.length-before,journal:this.raw('configured_compact_journal_v3'),run:this.state.storage.sql.exec('SELECT status FROM sync_runs ORDER BY id DESC LIMIT 1').toArray()[0],pending:this.state.storage.sql.exec('SELECT COUNT(*) AS n FROM pending_assignment_projections').toArray()[0].n});}
  if(action==='/seed-retained'){
   if(this.raw('configured_runtime_v1').cycle!==1)throw Error('Fixture seed only between first two cycles');
   const template=this.state.storage.sql.exec('SELECT * FROM assignments ORDER BY canvas_id LIMIT 1').toArray()[0],keys=Object.keys(template);
   for(let i=0;i<18;i++){const row={...template,canvas_id:10000+i,course_id:7+Math.floor(i/9),pruned_at:i<16?'2026-10-14T00:00:00.000Z':null};this.state.storage.sql.exec('INSERT INTO assignments('+keys.join(',')+') VALUES('+keys.map(()=>'?').join(',')+')',...keys.map(k=>row[k]));}
   return Response.json({retained:18,marked:16});
  }
  if(action==='/cycle'){
   this.records=[];this.alarmWrites=0;this.captured=true;const start=this.raw('configured_runtime_v1'),startCall=this.http.calls.length;let steps=0;
   try{while(this.raw('configured_runtime_v1').cycle===start.cycle){if(++steps>600)throw Error('Cycle bound');const state=this.raw('configured_runtime_v1'),wake=this.raw('configured_wake_v1');this.stage=state.stage==='source'?`source:${state.source.phase}`:state.stage;this.now=wake.dueAt;await this.runtime.alarm({setAlarm:async()=>{this.alarmWrites++;}});}}
   finally{this.captured=false;}
   const end=this.raw('configured_runtime_v1'),runs=this.state.storage.sql.exec('SELECT id,status,courses_seen,assignments_seen,changes_pushed FROM sync_runs ORDER BY id DESC LIMIT 2').toArray(),pending=this.state.storage.sql.exec('SELECT COUNT(*) AS n FROM pending_assignment_projections').toArray()[0].n;
   const audit=this.state.storage.sql.exec('SELECT started_at,finished_at FROM sync_runs ORDER BY id DESC LIMIT 2').toArray(),idleAfterCompletionMs=Date.parse(audit[0].started_at)-Date.parse(audit[1].finished_at),historicalRun43Unchanged=this.originalRun43===JSON.stringify(this.state.storage.sql.exec('SELECT * FROM sync_runs WHERE id=43').toArray()[0]??null),retainedMarkerCount=this.state.storage.sql.exec('SELECT COUNT(*) AS n FROM assignments WHERE pruned_at IS NOT NULL').one().n;
   const canonical=await exportCanonicalState(createDurableSqlDatabase(this.storage),this.profile),hash=async(v:any)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(v)))),n=>n.toString(16).padStart(2,'0')).join('');const providerDigest=await hash({pages:this.http.pages,blocks:this.http.blocks}),stateDigest=await hash(['configured_runtime_v1','configured_canonical_cycle_v1','configured_compact_journal_v3','configured_compact_coordinator_v3','configured_wake_v1'].map(t=>this.raw(t)));
   return Response.json({...this.metrics(),...(url.searchParams.has('debug')?{stateDocuments:['configured_runtime_v1','configured_canonical_cycle_v1','configured_compact_journal_v3','configured_compact_coordinator_v3','configured_wake_v1'].map(t=>this.raw(t))}:{}),canonicalDigest:canonical.digest,providerDigest,stateDigest,idleAfterCompletionMs,historicalRun43Unchanged,retainedMarkerCount,steps,cycle:start.cycle,subrequests:this.http.calls.length-startCall,runs,pending,complete:end.cycle===start.cycle+1,profiledSource:'current source imports plus actual configured worker storage wrapper'});
  }
  throw Error('Unknown action');
 }catch(error){this.captured=false;return Response.json({error:String(error),stage:this.stage,providerCalls:this.http?.calls.length,metrics:this.metrics()},{status:409});}}
}
export default {fetch(request:Request,env:any){return env.TEST.get(env.TEST.idFromName('profile')).fetch(request);}};
