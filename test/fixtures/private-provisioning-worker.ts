/** TEST ONLY: inspection route never ships with production provisioning. */
import {ConfiguredCanvasSyncObject as Base} from '../../src/cloudflare/private-provisioning-worker.js';
export {PrivateProvisioning,default} from '../../src/cloudflare/private-provisioning-worker.js';
export class ConfiguredCanvasSyncObject extends Base {
 constructor(private context:any,env:any){super(context,env);}
 async fetch(request:Request):Promise<Response>{
  if(new URL(request.url).pathname==='/guards-test-only'){
   const body=await request.json() as any;
   if(body.kind==='auth-phase'){
    const row=this.context.storage.sql.exec('SELECT document FROM configured_credentials_v1 WHERE slot=1').toArray()[0],document=JSON.parse(row.document);document.phase=body.value;this.context.storage.sql.exec('UPDATE configured_credentials_v1 SET document=? WHERE slot=1',JSON.stringify(document));
   }
   if(body.kind==='meta')this.context.storage.sql.exec('UPDATE meta SET value=? WHERE key=?',body.value,'status-test');
   if(body.kind==='alarm')body.value===null?await this.context.storage.deleteAlarm():await this.context.storage.setAlarm(body.value);
   if(body.kind==='activation')body.value===null?await this.context.storage.delete('private-activation-claim-v1'):await this.context.storage.put('private-activation-claim-v1',body.value);
   if(body.kind==='drop-wake'){
    const schema=this.context.storage.sql.exec("SELECT sql FROM sqlite_master WHERE name='configured_wake_v1'").toArray()[0].sql;
    const rows=this.context.storage.sql.exec('SELECT * FROM configured_wake_v1').toArray();
    this.context.storage.sql.exec('DROP TABLE configured_wake_v1');return Response.json({schema,rows});
   }
   if(body.kind==='restore-wake'){this.context.storage.sql.exec(body.value.schema);for(const row of body.value.rows)this.context.storage.sql.exec('INSERT INTO configured_wake_v1(slot,document) VALUES(?,?)',row.slot,row.document);}
   return Response.json({ok:true});
  }
  if(new URL(request.url).pathname==='/runtime-test-only'){
   if(request.method==='POST')this.context.storage.sql.exec('UPDATE configured_runtime_v1 SET document=? WHERE slot=1',await request.text());
   return Response.json(JSON.parse(this.context.storage.sql.exec('SELECT document FROM configured_runtime_v1 WHERE slot=1').toArray()[0].document));
  }
  if(new URL(request.url).pathname==='/receipt-test-only'){
   if(request.method==='POST')await this.context.storage.put('private-provisioning-claim-v1',await request.json());
   return Response.json(await this.context.storage.get('private-provisioning-claim-v1'));
  }
  if(new URL(request.url).pathname==='/snapshot-test-only'){
   const tables=this.context.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' ORDER BY name").toArray();
   const rows=tables.map((t:any)=>({name:t.name,rows:this.context.storage.sql.exec('SELECT * FROM "'+t.name.replaceAll('"','""')+'"').toArray()}));
   return Response.json({rows,claim:await this.context.storage.get('private-provisioning-claim-v1'),alarm:await this.context.storage.getAlarm()});
  }
  if(new URL(request.url).pathname==='/delay-test-only'){
   const row=this.context.storage.sql.exec('SELECT document FROM configured_wake_v1 WHERE slot=1').toArray()[0],wake=JSON.parse(row.document);wake.dueAt=Date.now()+600000;
   this.context.storage.sql.exec('UPDATE configured_wake_v1 SET document=? WHERE slot=1',JSON.stringify(wake));return Response.json({dueAt:wake.dueAt});
  }
  if(new URL(request.url).pathname==='/inspect-test-only')return Response.json({claim:await this.context.storage.get('private-provisioning-claim-v1'),alarm:await this.context.storage.getAlarm(),tables:this.context.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table'").toArray(),credentials:this.context.storage.sql.exec('SELECT document FROM configured_credentials_v1').toArray()});
  return super.fetch(request);
 }
}
