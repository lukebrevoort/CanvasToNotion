/** Operator invokes only after action-time approval, with input redirected from
 * a protected local file/pipe. No secrets in args, environment, stdout or errors.
 * Usage: node --import tsx src/cloudflare/provision-local.ts http://127.0.0.1:8787
 * Input JSON: {capability,nonce,document,credentials}. No automatic retries. */
import {pathToFileURL} from 'node:url';
export async function provisionLocal(endpoint:string,input:AsyncIterable<Uint8Array>,send:typeof fetch=fetch):Promise<void>{
 const url=new URL(endpoint);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('Invalid local provisioning endpoint');
 let size=0;const chunks:Uint8Array[]=[];for await(const chunk of input){size+=chunk.byteLength;if(size>9*1024*1024)throw Error('Provisioning input too large');chunks.push(chunk);}
 const raw=Buffer.concat(chunks),value=JSON.parse(raw.toString('utf8'));raw.fill(0);
 if(!value||Object.keys(value).sort().join(',')!=='capability,credentials,document,nonce'||!/^([a-f0-9]{64})$/.test(value.capability))throw Error('Invalid provisioning input');
 const response=await send(new URL('/provision',url),{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:`Bearer ${value.capability}`},body:JSON.stringify({nonce:value.nonce,document:value.document,credentials:value.credentials}),signal:AbortSignal.timeout(60000)});
 if(response.status!==200)throw Error('Provisioning outcome requires private inspection; do not retry');
 const result=await response.json() as {status?:string};if(result.status!=='provisioned-disabled')throw Error('Provisioning outcome requires private inspection; do not retry');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 provisionLocal(process.argv[2]??'',process.stdin).then(()=>process.stdout.write('Provisioned disabled. Verify private readback before activation.\n'),()=>{process.stderr.write('Provisioning failed or outcome uncertain. Inspect privately; do not retry.\n');process.exitCode=1;});
}
