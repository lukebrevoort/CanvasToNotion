/** Isolated in-memory fake provider, never global fetch or real credentials. */
import type {RuntimeProfile} from '../../src/cloudflare/runtime-profile.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
export function configuredHttp(profile:RuntimeProfile,mode='normal'){
 let seq=100;const pages:Record<string,any>={},blocks:Record<string,any[]>={},calls:{path:string;method:string}[]=[];
 let description='<p>Example</p>';
 const props=(p:any)=>Object.fromEntries(Object.entries(p).map(([k,v]:any)=>[k,{...v,type:Object.keys(v)[0]}]));
 const fetch:typeof globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input)),method=init?.method??'GET',body=init?.body?JSON.parse(String(init.body)):null;calls.push({path:u.pathname,method});
  if(u.origin===profile.canvasOrigin){
   if(u.pathname.endsWith('/token'))return Response.json({access_token:'fake-new',expires_in:3600});
   if(u.pathname.endsWith('/users/self'))return Response.json({id:123});
   if(u.pathname.endsWith('/courses'))return Response.json(mode==='empty'?[]:[{id:7,name:'Course',course_code:'TEST'}]);
   if(u.pathname.endsWith('/assignment_groups')){
    const attempt=calls.filter(c=>c.path===u.pathname).length;
    if(mode==='transient-canvas-groups'&&attempt===1)return new Response('private throttled body',{status:429,headers:{'Retry-After':'0'}});
    if(mode==='denied-canvas-groups')return new Response('private denied body',{status:403});
    return Response.json([]);
   }
   return Response.json([{id:42,course_id:7,name:['changes','malformed-freeze','partial-details'].includes(mode)&&Object.values(pages).some(p=>p.properties.AssignmentID)?'Changed assignment':'Assignment',description,submission_types:['online_text_entry'],submission:{assignment_id:42,user_id:123,workflow_state:'submitted',score:null,grade:null}}]);
  }
  if(u.origin!=='https://api.notion.com')throw Error('Wrong origin');
  const list=(results:any[])=>({results,has_more:false,next_cursor:null});
  if(u.pathname.includes('/data_sources/')&&method==='GET'){const course=u.pathname.endsWith(profile.coursesDsId);const schema:Record<string,string>=course?{Name:'title',CourseID:'number',Status:'select','Canvas URL':'url',Code:'rich_text',Term:'number',Start:'date',End:'date'}:{Name:'title',AssignmentID:'number',Status:'select',Late:'checkbox',Quiz:'checkbox','Canvas URL':'url',Priority:'select','Due Date':'date','Unlock Date':'date','Lock Date':'date','Points Possible':'number',Score:'number','Score %':'number','Assignment Group':'select','Group Weight':'number',Attempts:'number','Submission Types':'multi_select',Course:'relation','Do Not Sync':'checkbox',Hidden:'checkbox','In Progress':'checkbox'};return Response.json({object:'data_source',id:course?profile.coursesDsId:profile.assignmentsDsId,archived:false,in_trash:false,parent:{type:'database_id',database_id:course?profile.coursesDbId:profile.assignmentsDbId},properties:Object.fromEntries(Object.entries(schema).map(([k,type])=>[k,{type,...(type==='relation'?{relation:{data_source_id:profile.coursesDsId}}:{})}]))});}
  if(u.pathname.includes('/data_sources/'))return Response.json(list(Object.values(pages).filter(p=>p.parent.data_source_id===u.pathname.split('/')[3]&&p.properties[body.filter.property]?.number===body.filter.number.equals)));
  if(u.pathname==='/v1/pages'){
   if(body.parent.type!=='data_source_id')throw Error('Wrong parent');const pageId=id(seq++);
   pages[pageId]={object:'page',id:pageId,archived:false,in_trash:false,parent:body.parent,properties:props({...{'Do Not Sync':{checkbox:false},Hidden:{checkbox:false},'In Progress':{checkbox:false}},...body.properties})};blocks[pageId]=[];if(mode==='wrong-created-parent'&&body.parent.data_source_id===profile.assignmentsDsId)pages[pageId].parent={type:'data_source_id',data_source_id:profile.coursesDsId};
   if(mode==='lost-create'&&body.parent.data_source_id===profile.assignmentsDsId)throw Error('Committed create reply lost');return Response.json(pages[pageId]);
  }
  if(u.pathname.startsWith('/v1/pages/')){const p=pages[u.pathname.split('/').at(-1)!];if(method==='PATCH'){Object.assign(p.properties,props(body.properties));if(mode==='malformed-freeze'&&p.properties.AssignmentID)p.corruptNextRead=true;}else if(p.corruptNextRead){delete p.corruptNextRead;const malformed=structuredClone(p);delete malformed.properties['Do Not Sync'].checkbox;return Response.json(malformed);}return Response.json(p);}
  if(u.pathname.endsWith('/children')){
   const pageId=u.pathname.split('/').at(-2)!;
   if(method==='GET'){
    const start=Number(u.searchParams.get('start_cursor')??0),end=start+Number(u.searchParams.get('page_size')??100);
    const all=blocks[pageId]!,hasMore=end<all.length;
    return Response.json({results:all.slice(start,end),has_more:hasMore,next_cursor:hasMore?String(end):null});
   }
   const created=body.children.map((b:any)=>({...b,id:id(seq++),has_children:false,archived:false,in_trash:false,parent:{type:'page_id',page_id:pageId}}));
   const at=body.position?.type==='start'?0:body.position?.type==='after_block'?blocks[pageId]!.findIndex(b=>b.id===body.position.after_block.id)+1:blocks[pageId]!.length;
   blocks[pageId]!.splice(at,0,...created);
   if(mode==='partial-details'&&body.position)return Response.json({results:created.slice(0,1),has_more:true,next_cursor:'append-remainder'});
   return Response.json(list(created));
  }
  if(method==='DELETE'){const blockId=u.pathname.split('/').at(-1)!;for(const children of Object.values(blocks)){const at=children.findIndex(b=>b.id===blockId);if(at>=0)children.splice(at,1);}return Response.json({id:blockId});}
  throw Error('Unexpected fake route');
 };
return {fetch,pages,blocks,calls,setDescription:(html:string)=>{description=html;}};
}
