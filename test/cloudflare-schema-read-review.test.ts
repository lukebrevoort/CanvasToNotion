import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import {withFreshSchemaReads,withFreshSchemaReadContext} from '../src/cloudflare/schema-read-storage.js';

const ALL="SELECT name FROM sqlite_master WHERE type='table'";
const ONE=ALL+' AND name=?';
const metadata=(name='ordinary',type='table',schema='main')=>({schema,name,type,ncol:1,wr:0,strict:0});

test('schema review preserves branded receivers and lazy context/storage access',async()=>{
 let contextReads=0,sqlReads=0,execCalls=0;
 class Sql {
  #brand=true;
  get databaseSize(){assert.equal(this.#brand,true);return 123;}
  exec(q:string,...bindings:any[]){assert.equal(this.#brand,true);execCalls++;assert.equal(q,'SELECT ?');return {toArray:()=>bindings};}
 }
 const nativeSql=new Sql();
 class Storage {
  #brand=true;
  get sql(){assert.equal(this.#brand,true);sqlReads++;return nativeSql;}
  transactionSync<T>(f:()=>T){assert.equal(this.#brand,true);return f();}
  async sync(){assert.equal(this.#brand,true);}
  async setAlarm(at:number){assert.equal(this.#brand,true);return at;}
 }
 const nativeStorage=new Storage();
 class Context {
  #brand=true;
  get storage(){assert.equal(this.#brand,true);contextReads++;return nativeStorage;}
  blockConcurrencyWhile<T>(f:()=>Promise<T>){assert.equal(this.#brand,true);return f();}
 }
 const facade=withFreshSchemaReadContext(new Context());
 assert.equal(contextReads,0);assert.equal(sqlReads,0);assert.equal(execCalls,0);
 assert.equal(await facade.blockConcurrencyWhile(async()=>7),7);
 const storage=facade.storage;assert.equal(storage,facade.storage);assert.equal(contextReads,1);assert.equal(sqlReads,0);
 const sql=storage.sql;assert.equal(sql,storage.sql);assert.equal(sqlReads,1);assert.equal(sql.databaseSize,123);
 const detachedExec=sql.exec,detachedTransaction=storage.transactionSync,detachedSync=storage.sync,detachedAlarm=storage.setAlarm;
 assert.deepEqual(detachedExec('SELECT ?',41).toArray(),[41]);assert.equal(detachedTransaction(()=>42),42);await detachedSync();assert.equal(await detachedAlarm(43),43);
});

test('schema review delegates unreviewed query shapes and original cursor identity',()=>{
 const original={toArray:()=>[{untouched:true}]},calls:any[]=[];
 const storage={sql:{exec(q:string,...bindings:any[]){calls.push([q,bindings]);return original;}}};
 const facade=withFreshSchemaReads(storage);
 const cases:[string,any[]][]=[
  ['SELECT 1',[]],[ALL+';',[]],[ALL+' ORDER BY name',[]],[ALL.toLowerCase(),[]],
  [ALL+' AND name=\'ordinary\'',[]],[ALL+' AND name IN (\'ordinary\')',[]],
  [ALL,[1]],[ONE,[]],[ONE,[7]],[ONE,['ordinary','extra']],[ALL+' /* comment */',[]],
 ];
 for(const [query,bindings]of cases)assert.equal(facade.sql.exec(query,...bindings),original);
 assert.deepEqual(calls,cases);
});

test('schema review falls back unchanged on unsupported, malformed or unmetered metadata',()=>{
 const variants:any[]=[
  {throws:true},{rows:null},{rows:[]},{rows:[metadata()]},{rows:[null]},{rows:[{schema:'main',name:'a'}]},
  {rows:[metadata('sqlite_schema'),metadata('sqlite_schema')]},{rows:[metadata('sqlite_schema','view')]},{rows:[metadata('sqlite_schema','shadow')]},{rows:[metadata('sqlite_schema','table','temp')]},
  {rows:[metadata('sqlite_schema'),metadata('a','future-table-type')]},{rows:[metadata('sqlite_schema'),metadata('a'),metadata('a')]},
  {rows:[metadata('sqlite_schema'),metadata()],reads:undefined},{rows:[metadata('sqlite_schema'),metadata()],reads:NaN},{rows:[metadata('sqlite_schema'),metadata()],reads:-1},
  {rows:[metadata('sqlite_schema'),metadata()],writes:1},{rows:[metadata('sqlite_schema'),metadata()],writes:undefined},{consumeThrows:true},
 ];
 for(const variant of variants){
  const calls:any[]=[];const original={toArray:()=>[{name:'kept'}]};
  const storage={sql:{exec(q:string,...bindings:any[]){calls.push([q,bindings]);if(q!=='PRAGMA table_list')return original;if(variant.throws)throw Error('Read-only adapter rejected PRAGMA');return {rowsRead:Object.hasOwn(variant,'reads')?variant.reads:0,rowsWritten:Object.hasOwn(variant,'writes')?variant.writes:0,toArray:()=>{if(variant.consumeThrows)throw Error('Cursor unavailable');return variant.rows;}};}}};
  const query='  '+ONE+'  ',facade=withFreshSchemaReads(storage);
  assert.equal(facade.sql.exec(query,'Kept'),original,JSON.stringify(variant));
  assert.deepEqual(calls,[['PRAGMA table_list',[]],[query,['Kept']]]);
 }
});

test('schema review refreshes namespace evidence and filters exact names without SQL interpolation',()=>{
 let rows=[metadata('sqlite_schema'),metadata('ordinary')],reads=0;
 const facade:any=withFreshSchemaReads({sql:{exec(q:string){assert.equal(q,'PRAGMA table_list');reads++;return {rowsRead:0,rowsWritten:0,toArray:()=>rows};}}});
 assert.deepEqual(facade.sql.exec(ALL).toArray(),[{name:'ordinary'}]);
 rows=[metadata('synthetic_quoted\'table'),metadata('Synthetic_Upper'),metadata('syntheticXnear'),metadata('configured_quoted"table'),metadata('synthetic_virtual','virtual'),metadata('synthetic_shadow','shadow'),metadata('synthetic_view','view'),metadata('synthetic_temp','table','temp'),metadata('sqlite_schema')];
 assert.deepEqual(facade.sql.exec(ONE,"synthetic_quoted'table").toArray(),[{name:"synthetic_quoted'table"}]);
 assert.deepEqual(facade.sql.exec(ONE,'SYNTHETIC_QUOTED\'TABLE').toArray(),[]);
 assert.deepEqual(facade.sql.exec(ALL).toArray().map((r:any)=>r.name),["synthetic_quoted'table",'Synthetic_Upper','syntheticXnear','configured_quoted"table','synthetic_virtual','synthetic_shadow']);
 assert.equal(reads,4);
});

test('schema review cursor shares consumption across raw, next, one and toArray',()=>{
 const facade:any=withFreshSchemaReads({sql:{exec(){return {rowsRead:0,rowsWritten:0,toArray:()=>[metadata('sqlite_schema'),metadata('a'),metadata('b'),metadata('c')]};}}});
 const cursor:any=facade.sql.exec(ALL);assert.deepEqual(cursor.columnNames,['name']);assert.equal(cursor.rowsRead,0);assert.equal(cursor.rowsWritten,0);
 assert.deepEqual(cursor.next(),{done:false,value:{name:'a'}});assert.deepEqual(cursor.raw().next(),{done:false,value:['b']});assert.deepEqual(cursor.one(),{name:'c'});assert.deepEqual(cursor.toArray(),[]);assert.equal(cursor.next().done,true);
 const many:any=facade.sql.exec(ALL);assert.throws(()=>many.one());assert.deepEqual(many.toArray(),[]);
 const none:any=facade.sql.exec(ONE,'missing');assert.throws(()=>none.one());assert.deepEqual([...none],[]);
 const raw:any=facade.sql.exec(ALL).raw();assert.deepEqual(raw.toArray(),[['a'],['b'],['c']]);assert.equal(raw.next().done,true);
});

// The function is serialized after TypeScript compilation, so the fixture uses
// the reviewed source module while retaining real native workerd objects.
function fixtureCode(){
 class SchemaReviewFixture {
  state:any;
  constructor(state:any){this.state=state;}
  async alarm(){}
  async fetch(){
   const state=this.state,ctx=withFreshSchemaReadContext(state),storage=ctx.storage,raw=state.storage;
   const all="SELECT name FROM sqlite_master WHERE type='table'",one=all+' AND name=?';
   const checks:any[]=[];
   const equal=(a:any,b:any,label:string)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Error(label+': '+JSON.stringify({a,b}));};
   const compare=(label:string)=>{
    const original=raw.sql.exec(all),expected=original.toArray().map((r:any)=>r.name).sort();
    const actual=storage.sql.exec(all),names=actual.toArray().map((r:any)=>r.name).sort();equal(names,expected,label);equal(actual.rowsRead,0,label+' zero rows');equal(actual.rowsWritten,0,label+' zero writes');
    for(const name of [...expected,'missing','SYNTHETIC_EMPTY','sqlite_schema','synthetic_view'])equal(storage.sql.exec(one,name).toArray(),raw.sql.exec(one,name).toArray(),label+' exact '+name);
    for(const configured of [true,false]){const blocked=(values:string[])=>values.some(name=>configured?name.startsWith('synthetic_')||name.startsWith('dummy_')||name==='sync_journal_v1':name.startsWith('configured_'));equal(blocked(names),blocked(expected),label+' namespace');}
    checks.push({label,tables:names.length,rowsRead:actual.rowsRead});
   };
   compare('empty');
   for(const name of ['ordinary','Synthetic_Upper','syntheticXnotprefix',"synthetic_quoted'table",'dummy_quoted"table','configured_évidence','ordinary space']){raw.sql.exec('CREATE TABLE "'+name.replaceAll('"','""')+'"(slot INTEGER PRIMARY KEY, document TEXT)');compare('added '+name);}
   raw.sql.exec('CREATE VIEW synthetic_view AS SELECT 1 AS x');compare('view excluded');
   raw.sql.exec('CREATE VIRTUAL TABLE synthetic_virtual USING fts5(content)');compare('virtual/shadow included');
   raw.sql.exec('CREATE TABLE auto_sequence(id INTEGER PRIMARY KEY AUTOINCREMENT)');compare('sqlite_sequence');
   storage.transactionSync(()=>{compare('transaction');storage.transactionSync(()=>compare('nested transaction'));});
   try{storage.transactionSync(()=>{raw.sql.exec('CREATE TABLE synthetic_rollback(x INTEGER)');compare('in transaction mutation');throw Error('rollback expected');});}catch(e){if(String(e)!=='Error: rollback expected')throw e;}
   compare('rollback');await Promise.resolve();raw.sql.exec('CREATE TABLE synthetic_empty(x INTEGER)');compare('fresh after await');
   // Real native receivers, including getter, detached functions, context method,
   // KV, sync, transaction and alarm methods, remain valid through the facade.
   if(ctx.storage!==storage)throw Error('unstable storage facade');if(typeof storage.sql.databaseSize!=='number')throw Error('databaseSize getter');
   const transaction=storage.transactionSync,put=storage.put,get=storage.get,sync=storage.sync;
   equal(transaction(()=>storage.sql.exec('SELECT 42 AS n').one()),{n:42},'transaction receiver');await put('review-kv',43);equal(await get('review-kv'),43,'KV receiver');await sync();
   await storage.setAlarm(Date.now()+3600000);if(typeof await storage.getAlarm()!=='number')throw Error('alarm getter');await storage.deleteAlarm();equal(await storage.getAlarm(),null,'alarm delete');
   await ctx.blockConcurrencyWhile(async()=>{equal(await storage.get('review-kv'),43,'context receiver');});
   const oneCursor=storage.sql.exec(one,'ordinary');equal(oneCursor.one(),{name:'ordinary'},'one');equal(oneCursor.toArray(),[],'consumed one');
   for(const engine of [raw,storage]){const c=engine.sql.exec(all);let rejected=false;try{c.one();}catch{rejected=true;}equal(rejected,true,'many one rejected');equal(c.toArray(),[],'many one drained');}
   return Response.json({passed:true,checks,nativeReceivers:true});
  }
 }
 return {SchemaReviewFixture};
}

test('schema review validates native workerd facade, membership and fresh checks',async()=>{
 const source="const __name=(target,value)=>Object.defineProperty(target,'name',{value,configurable:true});\nimport {withFreshSchemaReadContext} from './src/cloudflare/schema-read-storage.ts';\nconst {SchemaReviewFixture}=("+fixtureCode.toString()+")();\nexport {SchemaReviewFixture};export default {fetch(request,env){return env.TEST.get(env.TEST.idFromName('schema-review')).fetch(request);}};";
 const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),sourcefile:'schema-review-worker.ts'},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
 const mf=new Miniflare({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,outboundService:()=>{throw Error('No outbound network');},durableObjects:{TEST:{className:'SchemaReviewFixture',useSQLite:true}}});
 try{const response=await mf.dispatchFetch('http://fixture/');const text=await response.text();assert.equal(response.status,200,text);const result=JSON.parse(text);assert.equal(result.passed,true);assert.equal(result.nativeReceivers,true);assert.ok(result.checks.length>=15);assert.ok(result.checks.every((c:any)=>c.rowsRead===0));}finally{await mf.dispose();}
});
