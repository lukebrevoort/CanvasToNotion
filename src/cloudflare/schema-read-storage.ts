/** Fresh, read-only metadata lookup optimization. No schema/data changes, cache,
 * omitted guards, credential handling, retries, or durable-state semantics.
 * Only these two reviewed table-membership queries are intercepted. */
type SqlLike={exec(query:string,...bindings:any[]):any};
type StorageLike={readonly sql:SqlLike};
const ALL="SELECT name FROM sqlite_master WHERE type='table'";
const ONE=ALL+' AND name=?';
type NameRow={name:string};
const nativeMethod=(target:object,key:PropertyKey)=>{
 const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
};
function targetName(query:unknown,bindings:readonly unknown[]):{name?:string}|null{
 if(typeof query!=='string')return null;
 const normalized=query.trim().replace(/\s+/g,' ');
 if(normalized===ALL&&bindings.length===0)return {};
 if(normalized===ONE&&bindings.length===1&&typeof bindings[0]==='string')return {name:bindings[0]};
 return null;
}
/** Cursor consumption matches the supported SQL cursor surface. No rows remain
 * after toArray(), and raw()/next()/one() share the same underlying position. */
function cursor(rows:NameRow[],rowsRead:number,rowsWritten:number){
 let index=0;
 const next=():IteratorResult<NameRow>=>index<rows.length?{done:false,value:rows[index++]!}:{done:true,value:undefined};
 const result={
  columnNames:['name'],rowsRead,rowsWritten,
  next,
  toArray:()=>{const rest=rows.slice(index);index=rows.length;return rest;},
  one:()=>{const rest=rows.slice(index);index=rows.length;if(rest.length!==1)throw Error('Expected exactly one metadata row');return rest[0]!;},
  raw:()=>({next:():IteratorResult<string[]>=>{const r=next();return r.done?{done:true,value:undefined}:{done:false,value:[r.value.name]};},[Symbol.iterator](){return this;},toArray(){const rest:string[][]=[];for(const r of this)rest.push(r);return rest;}}),
  [Symbol.iterator](){return this;},
 };
 return result;
}
function freshNames(sql:SqlLike):{rows:NameRow[];rowsRead:number;rowsWritten:number}|null{
 try{
  const c=sql.exec('PRAGMA table_list'),raw=c.toArray();
  if(!Array.isArray(raw))return null;
  const rows:NameRow[]=[],seen=new Set<string>();let mainSchema=0;
  for(const r of raw){
   if(!r||typeof r!=='object'||typeof r.schema!=='string'||typeof r.name!=='string'||typeof r.type!=='string')return null;
   if(r.schema!=='main')continue;
   if(!['table','virtual','shadow','view'].includes(r.type))return null;
   if(r.name==='sqlite_schema'){if(r.type!=='table'||++mainSchema!==1)return null;continue;}
   if(r.type==='view')continue;
   if(seen.has(r.name))return null;seen.add(r.name);rows.push({name:r.name});
  }
  // Even an empty native database exposes its main schema sentinel. Missing
  // or duplicate sentinel is not evidence that a database has no tables.
  if(mainSchema!==1)return null;
  // Native workerd exposes these counters. Adapters without them are not a
  // measured optimization target; preserve the original query instead.
  if(!Number.isSafeInteger(c.rowsRead)||c.rowsRead<0||!Number.isSafeInteger(c.rowsWritten)||c.rowsWritten!==0)return null;
  return {rows,rowsRead:c.rowsRead,rowsWritten:c.rowsWritten};
 }catch{return null;}
}
/** Preserve native receiver/brand semantics for transactions, sync, alarms,
 * getters and all other methods. sql is wrapped lazily, so disabled workers
 * neither access SQL nor initialize state merely by constructing the owner. */
export function withFreshSchemaReads<T extends StorageLike>(storage:T):T{
 let sqlFacade:SqlLike|undefined;
 return new Proxy(storage,{
  get(target,key){
   if(key!=='sql')return nativeMethod(target,key);
   if(!sqlFacade){
    const sql=Reflect.get(target,'sql',target) as SqlLike;
    sqlFacade=new Proxy(sql,{get(target,key){
     if(key!=='exec')return nativeMethod(target,key);
     return (query:string,...bindings:any[])=>{
      const match=targetName(query,bindings);
      if(match){
       const found=freshNames(target);
       if(found)return cursor(match.name===undefined?found.rows:found.rows.filter(r=>r.name===match.name),found.rowsRead,found.rowsWritten);
      }
      // Unsupported metadata/PRAGMA shape falls back to the exact original
      // statement. A fallback costs reads; it never drops a correctness check.
      return target.exec(query,...bindings);
     };
    }});
   }
   return sqlFacade;
  },
 });
}

/** Keep the original DurableObjectState/context and its native receivers intact.
 * Only the lazily obtained storage facade changes. */
export function withFreshSchemaReadContext<T extends {readonly storage:StorageLike}>(context:T):T{
 let storage:StorageLike|undefined;
 return new Proxy(context,{get(target,key){
  if(key!=='storage')return nativeMethod(target,key);
  return storage??=withFreshSchemaReads(Reflect.get(target,key,target));
 }});
}
