/** Configured projection effects. Call only inside the owner's admitted journal
 * operation. One provider/budget covers discovery, mutation and exact readback.
 * This module never acknowledges canonical work or acquires credentials. */
import type { Client } from '@notionhq/client';
import type { AssignmentRow, PendingProjection } from '../store/core.js';
import { assignmentProperties } from '../notion/projector-core.js';
import { detailsAppendBatches, detailsAppendPosition, detailsBlocks, replaceDetailsSection } from '../notion/blocks.js';
import { projectionActivity, ensureRevisionActivity } from '../notion/activity.js';
import { readConfiguredPage, readConfiguredPageEvidence, assertPreservedHumanContent, retrieveConfiguredPage } from './provider-readback.js';
import { assertConfiguredNotionAppendFits } from './provider-notion-core.js';
import { assertRuntimeProfile, notionId, type RuntimeProfile } from './runtime-profile.js';
import type { createNotionProvider } from './providers.js';
import {notionProjectionDate} from './notion-projection-date.js';
type Provider = ReturnType<typeof createNotionProvider>;
export interface ConfiguredCourseRow { canvas_id:number; name:string; course_code:string|null; term_id:number|null; start_at:string|null; end_at:string|null; active:number }
function fail():never { throw Error('Configured projection verification failed'); }
async function destination(provider:Provider,profile:RuntimeProfile,kind:'course'|'assignment'){
  const course=kind==='course',source=course?profile.coursesDsId:profile.assignmentsDsId;
  const raw=await provider.client.dataSources.retrieve({data_source_id:source}) as any;
  if(raw.object!=='data_source'||raw.archived!==false||raw.in_trash!==false||raw.parent?.type!=='database_id'||notionId(raw.parent.database_id)!==(course?profile.coursesDbId:profile.assignmentsDbId))fail();
  const schema:Record<string,string>=course?{Name:'title',CourseID:'number',Status:'select','Canvas URL':'url',Code:'rich_text',Term:'number',Start:'date',End:'date'}:
    {Name:'title',AssignmentID:'number',Status:'select',Late:'checkbox',Quiz:'checkbox','Canvas URL':'url',Priority:'select','Due Date':'date','Unlock Date':'date','Lock Date':'date','Points Possible':'number',Score:'number','Score %':'number','Assignment Group':'select','Group Weight':'number',Attempts:'number','Submission Types':'multi_select',Course:'relation','Do Not Sync':'checkbox',Hidden:'checkbox','In Progress':'checkbox'};
  for(const [name,type] of Object.entries(schema))if(raw.properties?.[name]?.type!==type)fail();
  if(!course&&notionId(raw.properties.Course.relation?.data_source_id)!==profile.coursesDsId)fail();
}
function bodyClient(provider:Provider,profile:RuntimeProfile,canvasId:number,pageId:string,roots:readonly string[],details:readonly string[]):Client {
  const anchors=new Set(roots),deletable=new Set(details),raw=provider.client;
  const validPage=(id:unknown)=>{if(notionId(id)!==pageId)fail();};
  const observe=(response:any)=>{for(const block of response.results){
    if(block.object!=='block'||block.archived!==false||block.in_trash!==false||block.parent?.type!=='page_id'||notionId(block.parent.page_id)!==pageId)fail();
    anchors.add(notionId(block.id));
  }return response;};
  return {pages:{retrieve:async(a:any)=>{validPage(a.page_id);return retrieveConfiguredPage(provider,profile,{kind:'assignment',canvasId,pageId});}},blocks:{
    delete:async(a:any)=>{const id=notionId(a.block_id);if(!deletable.delete(id))fail();return raw.blocks.delete(a);},
    children:{list:async(a:any)=>{validPage(a.block_id);return observe(await raw.blocks.children.list(a));},
      append:async(a:any)=>{validPage(a.block_id);if(a.position?.type==='after_block'&&!anchors.has(notionId(a.position.after_block.id)))fail();return observe(await raw.blocks.children.append(a));}}
  }} as unknown as Client;
}
async function unique(provider:Provider,profile:RuntimeProfile,kind:'assignment'|'course',canvasId:number):Promise<string|null> {
  assertRuntimeProfile(profile);
  if(provider.profileFingerprint!==profile.fingerprint||!Number.isSafeInteger(canvasId)||canvasId<1)fail();
  const ds=kind==='assignment'?profile.assignmentsDsId:profile.coursesDsId,key=kind==='assignment'?'AssignmentID':'CourseID';
  const ids=new Set<string>(),cursors=new Set<string>();let cursor:string|undefined;
  for(let i=0;i<20;i++) {
    const res=await provider.client.dataSources.query({data_source_id:ds,filter:{property:key,number:{equals:canvasId}},page_size:100,...(cursor?{start_cursor:cursor}:{})});
    for(const raw of res.results as any[]) {
      if(raw.object!=='page'||raw.archived!==false||raw.in_trash!==false||raw.parent?.type!=='data_source_id'||notionId(raw.parent.data_source_id)!==ds||raw.properties?.[key]?.type!=='number'||raw.properties[key].number!==canvasId)fail();
      const id=notionId(raw.id);if(ids.has(id)||ids.size)fail();ids.add(id);
    }
    if(res.has_more===false)return [...ids][0]??null;
    if(typeof res.next_cursor!=='string'||!res.next_cursor||cursors.has(res.next_cursor))fail();
    cursor=res.next_cursor;cursors.add(cursor);
  }
  return fail();
}
async function guarded<T>(provider:Provider,work:()=>Promise<T>):Promise<T>{
  try{return await work();}catch{provider.rejectVerification();return fail();}
}
export function configuredCourseProperties(profile:RuntimeProfile,row:ConfiguredCourseRow){
  assertRuntimeProfile(profile);
  return {Name:{title:[{text:{content:row.name}}]},CourseID:{number:row.canvas_id},Status:{select:{name:'Active'}},
    'Canvas URL':{url:`${profile.canvasOrigin}/courses/${row.canvas_id}`},Code:{rich_text:row.course_code?[{text:{content:row.course_code}}]:[]},Term:{number:row.term_id},Start:{date:row.start_at?{start:notionProjectionDate(row.start_at)}:null},End:{date:row.end_at?{start:notionProjectionDate(row.end_at)}:null}};
}
/** Read-only verification of one known course projection and its unique identity. */
export async function verifyConfiguredCourseProjection(provider:Provider,profile:RuntimeProfile,row:ConfiguredCourseRow,pageId:string){
 return guarded(provider,async()=>{
  if(row.active!==1)fail();
  const evidence=await readConfiguredPageEvidence(provider,profile,{kind:'course',canvasId:row.canvas_id,pageId},configuredCourseProperties(profile,row));
  if(await unique(provider,profile,'course',row.canvas_id)!==notionId(pageId))fail();
  provider.assertOperationComplete();return evidence;
 });
}
export async function reconcileConfiguredCourseReadOnly(provider:Provider,profile:RuntimeProfile,row:ConfiguredCourseRow){
 return guarded(provider,async()=>{
  if(row.active!==1)fail();
  await destination(provider,profile,'course');
  const pageId=await unique(provider,profile,'course',row.canvas_id);if(pageId===null)fail();
  const evidence=await verifyConfiguredCourseProjection(provider,profile,row,pageId);
  provider.assertOperationComplete();return {pageId,evidence};
 });
}
export async function projectConfiguredCourse(provider:Provider,profile:RuntimeProfile,row:ConfiguredCourseRow){
  return guarded(provider,async()=>{
    if(row.active!==1)fail();
    await destination(provider,profile,'course');
    const props=configuredCourseProperties(profile,row);
    const existing=await unique(provider,profile,'course',row.canvas_id);
    if(existing)await readConfiguredPageEvidence(provider,profile,{kind:'course',canvasId:row.canvas_id,pageId:existing});
    const response=existing?await provider.client.pages.update({page_id:existing,properties:props}):await provider.client.pages.create({parent:{database_id:profile.coursesDbId},properties:props});
    const pageId=notionId(response.id);
    const evidence=await verifyConfiguredCourseProjection(provider,profile,row,pageId);
    provider.assertOperationComplete();return {pageId,evidence};
  });
}
export interface ConfiguredAssignmentInput {row:AssignmentRow;pending:PendingProjection;coursePageId:string;courseLabel:string}
export function configuredAssignmentExpectation(profile:RuntimeProfile,input:ConfiguredAssignmentInput){
  assertRuntimeProfile(profile);const {row,coursePageId,courseLabel}=input;
    const domain=new URL(profile.canvasOrigin).hostname;
    const props=assignmentProperties(row,domain,courseLabel);
    // Mirror removals too; omission would leave stale dates, scores and groups.
    for(const key of ['Due Date','Unlock Date','Lock Date']){
      props[key]??={date:null};
      if(props[key].date)props[key].date.start=notionProjectionDate(props[key].date.start);
    }
    for(const key of ['Points Possible','Score','Score %','Group Weight','Attempts'])props[key]??={number:null};
    props['Assignment Group']??={select:null};props['Submission Types']??={multi_select:[]};
    props.Course={relation:[{id:notionId(coursePageId)}]};
    const details=detailsBlocks(row,{status:props.Status.select.name,canvasDomain:domain});
  return {props,details};
}
/** Read-only proof of a new-page projection; never creates or repairs content. */
export async function verifyNewConfiguredAssignmentProjection(provider:Provider,profile:RuntimeProfile,input:ConfiguredAssignmentInput){
 const captured=structuredClone(input);
 return guarded(provider,async()=>{
  const {row,pending}=captured;
  if(pending.is_new!==1||pending.assignment_id!==row.canvas_id||![0,1].includes(pending.force_details)||row.pruned_at!==undefined&&row.pruned_at!==null)fail();
  if(projectionActivity({assignmentId:row.canvas_id,revision:pending.revision,isNew:true,changedFields:JSON.parse(pending.changed_fields)})!==null)fail();
  await destination(provider,profile,'assignment');
  const pageId=await unique(provider,profile,'assignment',row.canvas_id);if(pageId===null)fail();
  const {props,details}=configuredAssignmentExpectation(profile,captured);
  const evidence=await readConfiguredPageEvidence(provider,profile,{kind:'assignment',canvasId:row.canvas_id,pageId},props,{details});
  if(evidence.frozen||await unique(provider,profile,'assignment',row.canvas_id)!==pageId)fail();
  provider.assertOperationComplete();return {pageId,pushed:true as const,evidence};
 });
}
export async function projectConfiguredAssignment(provider:Provider,profile:RuntimeProfile,input:{row:AssignmentRow;pending:PendingProjection;coursePageId:string;courseLabel:string}){
  // Detached before the first await; the owner separately rechecks canonical SQL.
  const {row,pending,coursePageId,courseLabel}=structuredClone(input);
  return guarded(provider,async()=>{
    // Preserve opaque pruning provenance. Neither skip nor recreate is authorized.
    if(row.pruned_at!==undefined&&row.pruned_at!==null)fail();
    if(pending.assignment_id!==row.canvas_id||![0,1].includes(pending.is_new)||![0,1].includes(pending.force_details))fail();
    const changedFields=JSON.parse(pending.changed_fields) as string[];
    const activity=projectionActivity({assignmentId:row.canvas_id,revision:pending.revision,isNew:!!pending.is_new,changedFields});
    const lookupStart=provider.state().used;
    const existing=await unique(provider,profile,'assignment',row.canvas_id);
    const identityRequests=provider.state().used-lookupStart;
    const observed=existing?await readConfiguredPage(provider,profile,{kind:'assignment',canvasId:row.canvas_id,pageId:existing}):null;
    const before=observed?.evidence;
    if(before?.frozen){provider.assertOperationComplete();return {pageId:before.pageId,pushed:false,evidence:before};}
    await destination(provider,profile,'assignment');
    const {props,details}=configuredAssignmentExpectation(profile,{row,pending,coursePageId,courseLabel});
    if(details.length>400)fail();
    const batches=detailsAppendBatches(details);
    // Later batches follow a returned block UUID. Every normalized UUID takes
    // the same space in the serialized position, even before its value is known.
    const batchAnchor='00000000-0000-0000-0000-000000000000';
    for(const [index,children] of batches.entries()){
      assertConfiguredNotionAppendFits(children,detailsAppendPosition(index===0?observed?.detailsAfter:batchAnchor));
    }

    // Reserve requests for the whole operation, including a root readback for
    // every partial append response. Extra provider pagination still fails shut.
    const priorRootPages=observed?.rootReadRequests??1;
    const rootPages=Math.max(priorRootPages,Math.ceil(((before?.rootIds.length??2)+details.length+2)/100));
    const detailsWrites=batches.length+(before?.detailsIds.length??0)+(existing?0:1);
    const activityRequests=activity?3+2*rootPages:0;
    const priorReadback=before?.readRequests??2;
    const fullReadback=priorReadback-priorRootPages+rootPages;
    const remainingReads=priorRootPages+batches.length*rootPages+fullReadback+identityRequests;
    // Keep the previous reservation as a floor when it allows more headroom.
    const previousReadReserve=2*rootPages+priorReadback+2;
    const required=2+detailsWrites+activityRequests+Math.max(remainingReads,previousReadReserve);
    if(provider.remainingRequests()<required)fail();
    const response=existing?await provider.client.pages.update({page_id:existing,properties:props}):await provider.client.pages.create({parent:{database_id:profile.assignmentsDbId},properties:props});
    const pageId=notionId(response.id),client=bodyClient(provider,profile,row.canvas_id,pageId,before?.rootIds??[],before?.detailsIds??[]);
    // A create response containing a UUID is not authority to edit that page's
    // body. Revalidate the destination/identity and live freeze before doing so.
    const current=await retrieveConfiguredPage(provider,profile,{kind:'assignment',canvasId:row.canvas_id,pageId});
    if(current.properties['Do Not Sync'].checkbox)fail();
    // Always refresh Details for a captured pending revision, including repairs
    // that have no changed fields and pages newly created from an old pending row.
    await replaceDetailsSection(client,pageId,details);
    if(activity&&await ensureRevisionActivity(client,pageId,activity)==='frozen')fail();
    const after=await readConfiguredPageEvidence(provider,profile,{kind:'assignment',canvasId:row.canvas_id,pageId},props,{details,...(activity?{activity}:{})});
    if(after.frozen)fail();
    if(before)assertPreservedHumanContent(provider,before,after);
    if(await unique(provider,profile,'assignment',row.canvas_id)!==pageId)fail();
    provider.assertOperationComplete();return {pageId,pushed:true,evidence:after};
  });
}
