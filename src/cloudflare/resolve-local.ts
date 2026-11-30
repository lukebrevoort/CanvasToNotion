/** Read-only object ID resolution before reviewing the final import manifest.
 * stdin JSON: {capability}; output contains only reviewed nonsecret target IDs. */
import {pathToFileURL} from 'node:url';
export async function resolveLocal(endpoint:string,input:AsyncIterable<Uint8Array>,send:typeof fetch=fetch):Promise<{accountId:string;objectName:string;objectId:string;profileFingerprint:string}>{
 const url=new URL(endpoint);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('Invalid local resolution endpoint');
 let size=0;const chunks:Uint8Array[]=[];for await(const chunk of input){size+=chunk.byteLength;if(size>1024)throw Error('Resolution input too large');chunks.push(chunk);}
 const raw=Buffer.concat(chunks),value=JSON.parse(raw.toString('utf8'));raw.fill(0);
 if(!value||Object.keys(value).join(',')!=='capability'||!/^([a-f0-9]{64})$/.test(value.capability))throw Error('Invalid resolution input');
 const response=await send(new URL('/resolve',url),{method:'GET',redirect:'error',headers:{Authorization:`Bearer ${value.capability}`},signal:AbortSignal.timeout(60000)});
 if(response.status!==200)throw Error('Resolution refused');const result=await response.json() as {accountId:string;objectName:string;objectId:string;profileFingerprint:string};
 if(!result||Object.keys(result).sort().join(',')!=='accountId,objectId,objectName,profileFingerprint'||!/^([a-f0-9]{32})$/.test(result.accountId)||!/^([a-f0-9]{64})$/.test(result.objectId)||!/^([a-f0-9]{64})$/.test(result.profileFingerprint)||!/^[-A-Za-z0-9_]{1,80}$/.test(result.objectName))throw Error('Resolution result invalid');
 return result;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 resolveLocal(process.argv[2]??'',process.stdin).then(result=>process.stdout.write(JSON.stringify(result)+'\n'),()=>{process.stderr.write('Private target resolution failed.\n');process.exitCode=1;});
}
