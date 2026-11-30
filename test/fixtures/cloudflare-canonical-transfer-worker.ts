/** Test-only RPC surface; NEVER a deployment entry point. */
import { createStore } from '../../src/store/core.js';
import { createDurableSqlDatabase } from '../../src/cloudflare/canonical-sql.js';
import { createRuntimeProfile } from '../../src/cloudflare/runtime-profile.js';
import { CanonicalStateImporter, exportCanonicalState } from '../../src/cloudflare/canonical-transfer.js';
import type { DurableSqlStorage } from '../../src/cloudflare/sqlite-storage.js';
export class TransferFixture {
  constructor(private state:{storage:DurableSqlStorage}){}
  async fetch(request:Request){
    try{
      const body=await request.json() as any, profile=await createRuntimeProfile(body.config);
      const db=createDurableSqlDatabase(this.state.storage);
      createStore(db,{now:()=>new Date().toISOString(),randomUUID:()=>crypto.randomUUID()});
      return Response.json(new URL(request.url).pathname==='/import'
        ? await new CanonicalStateImporter(this.state.storage,profile).import(body.document,body.digest)
        : await exportCanonicalState(db,profile));
    }catch{return Response.json({error:'fixture refused'},{status:409});}
  }
}
export default {fetch(request:Request,env:{TRANSFER:{idFromName(name:string):unknown;get(id:unknown):{fetch(request:Request):Promise<Response>}}}){return env.TRANSFER.get(env.TRANSFER.idFromName('fixture')).fetch(request);}};
