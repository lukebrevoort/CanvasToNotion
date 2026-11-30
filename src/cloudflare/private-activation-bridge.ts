/** Local-only helper. Never deploy. Bind PRIVATE_ACTIVATION remotely to the
 * reviewed target's PrivateActivation entrypoint after separate approval. */
export default {async fetch(request:Request,env:{PRIVATE_ACTIVATION:{fetch(request:Request):Promise<Response>}}){
 const url=new URL(request.url);
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!(['/activate','/identity-probe','/identity-user-agent-probe','/reconcile-identity','/resume-reconciled-identity','/recover-source-list','/resume-source-list','/recover-course-read','/resume-course-read','/recover-new-assignment-read','/resume-new-assignment-read'].includes(url.pathname)&&request.method==='POST'||['/live-status','/identity-recovery-plan','/identity-reconciliation-proof','/source-read-recovery-plan','/course-read-recovery-plan','/new-assignment-read-recovery-plan'].includes(url.pathname)&&request.method==='GET')||request.headers.has('Origin'))return new Response('Not found',{status:404});
 if(['/identity-probe','/identity-user-agent-probe','/reconcile-identity','/resume-reconciled-identity','/recover-source-list','/resume-source-list','/recover-course-read','/resume-course-read','/recover-new-assignment-read','/resume-new-assignment-read'].includes(url.pathname)){
  if(request.headers.get('Content-Type')!=='application/json'||!request.body)return new Response('Not found',{status:404});
  const reader=request.body.getReader();const chunks:Uint8Array[]=[];let size=0,count=0;
  let timer:ReturnType<typeof setTimeout>;const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Private body deadline')),3000);});
  try{for(;;){const part=await Promise.race([reader.read(),deadline]);if(part.done)break;if(++count>264)return new Response('Not found',{status:404});size+=part.value.byteLength;if(size>256)return new Response('Not found',{status:404});chunks.push(part.value);}}catch{return new Response('Not found',{status:404});}finally{clearTimeout(timer!);void reader.cancel().catch(()=>{});}
  const body=new Uint8Array(size);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.length;}
  return env.PRIVATE_ACTIVATION.fetch(new Request(request.url,{method:'POST',headers:request.headers,body}));
 }
 // HTTP adapters may represent a zero-byte POST as an empty stream. Consume
 // at most eight empty chunks through EOF, reject any bytes, and forward a
 // genuinely bodyless request.
 if(request.body){const reader=request.body.getReader();try{let empty=0;for(;;){const chunk=await reader.read();if(chunk.done)break;if(chunk.value.byteLength||++empty>8)return new Response('Not found',{status:404});}}finally{await reader.cancel();}}
 return env.PRIVATE_ACTIVATION.fetch(new Request(request.url,{method:request.method,headers:request.headers}));
}};
