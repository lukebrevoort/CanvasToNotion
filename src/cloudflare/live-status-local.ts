/** Read-only private telemetry; protected stdin {capability,objectId,profileFingerprint,digest}. */
import {pathToFileURL} from 'node:url';
function fail():never{throw Error('Private live status refused');}
const exact=(v:any,keys:string[])=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===keys.sort().join(',');
const num=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const stamp=(v:unknown)=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT[\d:.+-]+Z?$/.test(v)&&Number.isFinite(Date.parse(v));
export async function liveStatusLocal(endpoint:string,input:AsyncIterable<Uint8Array>,send:typeof fetch=fetch){
 const url=new URL(endpoint);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash)fail();
 let size=0;const chunks:Uint8Array[]=[];for await(const chunk of input){size+=chunk.byteLength;if(size>2048)fail();chunks.push(chunk);}
 const bytes=Buffer.concat(chunks);let expected:any;try{expected=JSON.parse(bytes.toString('utf8'));}finally{bytes.fill(0);}
 if(!exact(expected,['capability','objectId','profileFingerprint','digest'])||Object.values(expected).some(v=>typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v)))fail();
 const response=await send(new URL('/live-status',url),{method:'GET',redirect:'error',headers:{Authorization:`Bearer ${expected.capability}`},signal:AbortSignal.timeout(60000)});
 if(response.status!==200||!response.body)fail();const reader=response.body.getReader(),parts:Uint8Array[]=[];size=0;
 try{for(;;){const p=await reader.read();if(p.done)break;size+=p.value.byteLength;if(size>8192)fail();parts.push(p.value);}}finally{await reader.cancel();}
 const v=JSON.parse(Buffer.concat(parts).toString('utf8'));
 const run=(r:any)=>exact(r,['id','status','startedAt','finishedAt','courses','assignments','pushed'])&&num(r.id)&&r.id>0&&['running','ok'].includes(r.status)&&stamp(r.startedAt)&&(r.finishedAt===null||stamp(r.finishedAt))&&[r.courses,r.assignments,r.pushed].every(x=>x===null||num(x));
 if(!exact(v,['status','objectId','profileFingerprint','digest','state','revision','cycle','completedNewCycles','stage','sourcePhase','pending','captured','acknowledged','deferred','currentRun','latestCompletedNewRun','wake','alarm'])||v.status!=='persisted-live-status'||v.objectId!==expected.objectId||v.profileFingerprint!==expected.profileFingerprint||v.digest!==expected.digest||!['ready','in-progress-or-blocked'].includes(v.state)||
 ![v.revision,v.cycle,v.completedNewCycles,v.pending,v.captured,v.acknowledged,v.deferred].every(num)||!['source','course','coverage','assignment','finalization','next-cycle'].includes(v.stage)||!['me','courses','groups','assignments','observations','submission','source_complete','finalized'].includes(v.sourcePhase)||
 !run(v.currentRun)||!(v.latestCompletedNewRun===null||run(v.latestCompletedNewRun)&&v.latestCompletedNewRun.status==='ok')||!exact(v.wake,['phase','dueAt'])||!['ready','running'].includes(v.wake.phase)||!num(v.wake.dueAt)||!(v.alarm===null||num(v.alarm)))fail();
 return v;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)liveStatusLocal(process.argv[2]??'',process.stdin).then(v=>process.stdout.write(JSON.stringify(v)+'\n'),()=>{process.stderr.write('Private live status unavailable or inconsistent. No retry or recovery authorized.\n');process.exitCode=1;});
