/** Separate action-time approval required. stdin JSON: {capability}. */
import {pathToFileURL} from 'node:url';
export async function activateLocal(endpoint:string,input:AsyncIterable<Uint8Array>,send:typeof fetch=fetch):Promise<void>{
 const url=new URL(endpoint);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('Invalid local activation endpoint');
 let size=0;const chunks:Uint8Array[]=[];for await(const chunk of input){size+=chunk.byteLength;if(size>1024)throw Error('Activation input too large');chunks.push(chunk);}
 const raw=Buffer.concat(chunks),value=JSON.parse(raw.toString('utf8'));raw.fill(0);
 if(!value||Object.keys(value).join(',')!=='capability'||!/^([a-f0-9]{64})$/.test(value.capability))throw Error('Invalid activation input');
 const response=await send(new URL('/activate',url),{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${value.capability}`},signal:AbortSignal.timeout(60000)});
 if(response.status!==200)throw Error('Activation outcome requires private inspection; do not retry');
 if((await response.json() as {status?:string}).status!=='initial-alarm-armed')throw Error('Activation outcome requires private inspection; do not retry');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 activateLocal(process.argv[2]??'',process.stdin).then(()=>process.stdout.write('Initial alarm armed. Verify live results and unattended recurrence.\n'),()=>{process.stderr.write('Activation failed or outcome uncertain. Inspect privately; do not retry.\n');process.exitCode=1;});
}
