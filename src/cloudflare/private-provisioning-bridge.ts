/** Local-only Wrangler helper. Never deploy or bind publicly. The authenticated
 * remote service binding targets the temporary PrivateProvisioning entrypoint. */
export default {async fetch(request:Request,env:{PRIVATE_PROVISIONING:{fetch(request:Request):Promise<Response>}}){
 const url=new URL(request.url);
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!(url.pathname==='/provision'&&request.method==='POST'||['/resolve','/status'].includes(url.pathname)&&request.method==='GET')||request.headers.has('Origin'))return new Response('Not found',{status:404});
 return env.PRIVATE_PROVISIONING.fetch(request);
}};
