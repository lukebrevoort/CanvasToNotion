import Database from 'better-sqlite3';
import {createStore} from '../../src/store/core.js';
import {createRuntimeProfile} from '../../src/cloudflare/runtime-profile.js';
import {exportCanonicalState,CanonicalStateImporter} from '../../src/cloudflare/canonical-transfer.js';
import {ConfiguredCredentialOwner} from '../../src/cloudflare/configured-auth.js';
import {ConfiguredSyncRuntime} from '../../src/cloudflare/configured-runtime.js';
import type {HistoricalDisposition,HistoricalRun} from '../../src/cloudflare/historical-disposition.js';
import type {ProvisionStorage} from '../../src/cloudflare/private-provisioning.js';
import {configuredHttp} from './configured-http.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
export async function historicalFixture({initialize=false,imported=true}={}){
 const source=new Database(':memory:'),db=new Database(':memory:');let now=Date.parse('2026-11-04T12:00:00.000Z'),syncFault=false;
 const deps={now:()=>new Date(now).toISOString(),randomUUID:()=>crypto.randomUUID()};createStore(source,deps);
 source.prepare("INSERT INTO sync_runs(id,started_at,status,courses_seen,error) VALUES(43,'2026-11-03T11:00:00.000Z','running',1,'preserved synthetic evidence')").run();
 source.prepare("INSERT INTO sync_runs(id,started_at,finished_at,status,courses_seen,assignments_seen,changes_pushed) VALUES(44,'2026-11-04T01:00:00.000Z','2026-11-04T01:05:00.000Z','ok',1,1,1)").run();
 source.prepare("INSERT INTO meta VALUES('preserved','unchanged')").run();
 source.prepare("INSERT INTO courses(canvas_id,name,first_seen_at,last_seen_at) VALUES(99,'synthetic historical course',?,?)").run(deps.now(),deps.now());
 source.prepare("INSERT INTO assignments(canvas_id,course_id,name,first_seen_at,last_seen_at) VALUES(999,99,'synthetic pending',?,?)").run(deps.now(),deps.now());
 source.prepare("INSERT INTO pending_assignment_projections VALUES(999,'original-revision',0,'[]',1)").run();
 const config={deploymentId:'historical-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)},profile=await createRuntimeProfile(config);
 const snapshot=await exportCanonicalState(source,profile),original=source.prepare('SELECT * FROM sync_runs WHERE id=43').get() as HistoricalRun;
 const plan:HistoricalDisposition={version:1,profileFingerprint:profile.fingerprint,snapshotDigest:snapshot.digest,cutoverReference:'CF_test_cutover',decision:'exclude-exact-imported-history-from-new-writer',decidedAt:deps.now(),authorizationReference:'CF_test_authorization',notionCredentialRevocationReference:'CF_test_revocation_401',oldExecutorTermination:'unproven',oldRemoteEffects:'unresolved',residualCanvasAccess:'accepted-unproven',originalRuns:[original]};
 const kv=new Map<string,unknown>();let syncs=0,writes=0;
 const storage:ProvisionStorage={sql:{exec(q,...v){if(!/^\s*(SELECT|PRAGMA)\b/i.test(q))writes++;if(q.includes('CREATE TABLE')&&q.trim().split(';').filter(Boolean).length>1){db.exec(q);return {toArray:()=>[]};}const s=db.prepare(q),r=s.reader?s.all(...v):(s.run(...v),[]);return {toArray:()=>r as any};}},transactionSync:f=>db.transaction(f)(),sync:async()=>{syncs++;if(syncFault)throw Error('synthetic durability unknown');},get:async<T>(k:string)=>kv.get(k) as T|undefined,put:async(k,v)=>{writes++;kv.set(k,structuredClone(v));},getAlarm:async()=>null};
 if(imported){createStore(db,deps);await new CanonicalStateImporter(storage,profile).import(snapshot.document,snapshot.digest);}
 const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt','decrypt']);
 const auth=new ConfiguredCredentialOwner(storage,profile,key,'v1');
 const credentials={canvasAccessToken:'fake-canvas',canvasRefreshToken:'fake-refresh',canvasClientId:'fake-client',canvasClientSecret:'fake-secret',canvasExpiresAt:now+86400000,notionAccessToken:'fake-notion'};
 if(imported)await auth.initialize(credentials);
 const network=configuredHttp(profile,'empty');const owner=()=>new ConfiguredSyncRuntime(storage,profile,deps,auth,{fetch:network.fetch,requestBudget:50,operationTimeoutMs:20000},()=>now);
 let runtime=imported?owner():undefined;if(initialize)await runtime!.initialize(snapshot.digest,plan.cutoverReference,plan);
 return {source,db,config,profile,snapshot,plan,original,storage,kv,credentials,network,owner,get runtime(){return runtime!;},get now(){return now;},get writes(){return writes;},get syncs(){return syncs;},restart(){runtime=owner();},async advance(){now=(await runtime!.inspect()).wake!.dueAt;await runtime!.alarm({setAlarm:async()=>{}});},failSync(){syncFault=true;},close(){source.close();db.close();}};
}
