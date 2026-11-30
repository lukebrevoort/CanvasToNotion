/** Read-only persisted provisioning evidence. stdin JSON contains capability and
 * expected objectId/profileFingerprint/digest. No secrets in arguments/output. */
import {pathToFileURL} from 'node:url';
import type {ProvisionStatus} from './private-provisioning.js';
function refuse():never{throw Error('Private provisioning status refused');}
const hex=(x:unknown,n:number)=>typeof x==='string'&&new RegExp(`^[a-f0-9]{${n}}$`).test(x);
const exact=(x:unknown,keys:string[]):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join(',')===[...keys].sort().join(',');
export async function statusLocal(endpoint:string,input:AsyncIterable<Uint8Array>,send:typeof fetch=fetch):Promise<ProvisionStatus>{
 const url=new URL(endpoint);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash)refuse();
 let size=0;const chunks:Uint8Array[]=[];for await(const chunk of input){size+=chunk.byteLength;if(size>2048)refuse();chunks.push(chunk);}
 const raw=Buffer.concat(chunks);let value:unknown;try{value=JSON.parse(raw.toString('utf8'));}finally{raw.fill(0);}
 if(!exact(value,['capability','objectId','profileFingerprint','digest'])||![value.capability,value.objectId,value.profileFingerprint,value.digest].every(x=>hex(x,64)))refuse();
 const response=await send(new URL('/status',url),{method:'GET',redirect:'error',headers:{Authorization:`Bearer ${value.capability}`},signal:AbortSignal.timeout(60000)});
 if(response.status!==200||!response.body)refuse();
 const reader=response.body.getReader(),received:Uint8Array[]=[];size=0;
 try{for(;;){const item=await reader.read();if(item.done)break;size+=item.value.byteLength;if(size>4096)refuse();received.push(item.value);}}finally{await reader.cancel();}
 const result:unknown=JSON.parse(Buffer.concat(received).toString('utf8'));
 if(!exact(result,['status','objectId','profileFingerprint','digest','counts','keyVersion','runtime','alarm'])||result.status!=='provisioned-disabled-verified'||result.objectId!==value.objectId||result.profileFingerprint!==value.profileFingerprint||result.digest!==value.digest||typeof result.keyVersion!=='string'||!/^[-A-Za-z0-9_]{1,80}$/.test(result.keyVersion)||result.alarm!==null)refuse();
 const tables=['meta','sync_runs','courses','assignments','snapshots','pending_assignment_projections'];
 if(!exact(result.counts,tables)||Object.values(result.counts).some(n=>typeof n!=='number'||!Number.isSafeInteger(n)||n<0||n>20000)||!exact(result.runtime,['revision','cycle','stage','phase'])||result.runtime.revision!==0||result.runtime.cycle!==0||result.runtime.stage!=='source'||result.runtime.phase!=='ready')refuse();
 return result as unknown as ProvisionStatus;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 statusLocal(process.argv[2]??'',process.stdin).then(result=>process.stdout.write(JSON.stringify(result)+'\n'),()=>{process.stderr.write('Private provisioning status unavailable or inconsistent. Inspect privately; do not activate.\n');process.exitCode=1;});
}
