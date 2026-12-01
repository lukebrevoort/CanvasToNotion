/** Bounded authenticated readback using the SAME configured provider instance and
 * budget/deadline as the surrounding admitted operation. No writes or retries.
 * This is evidence, not admission or a substitute for a durable exact-revision ack. */
import { assertRuntimeProfile, notionId, type RuntimeProfile } from './runtime-profile.js';
import type { createNotionProvider } from './providers.js';
import type { RevisionActivity } from '../notion/activity.js';
import { DETAILS_HEADING, NOTES_HEADING, ACTIVITY_HEADING, equivalentRichTextUrl } from '../notion/blocks.js';
type Provider = ReturnType<typeof createNotionProvider>;
type ObjectValue = Record<string, any>;
const object=(x:unknown):x is ObjectValue=>!!x&&typeof x==='object'&&!Array.isArray(x);
function fail():never{throw Error('Configured Notion readback refused');}
async function digest(x:unknown){const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(x)));return Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');}
function page(raw:unknown,profile:RuntimeProfile,scope:{kind:'assignment'|'course';canvasId:number;pageId:string}):ObjectValue{
  if(!object(raw)||raw.object!=='page'||notionId(raw.id)!==notionId(scope.pageId)||raw.archived!==false||raw.in_trash!==false||!object(raw.properties)||!object(raw.parent))fail();
  const ds=scope.kind==='assignment'?profile.assignmentsDsId:profile.coursesDsId;
  if(raw.parent.type!=='data_source_id'||notionId(raw.parent.data_source_id)!==ds)fail();
  const key=scope.kind==='assignment'?'AssignmentID':'CourseID',identity=raw.properties[key];
  if(!object(identity)||identity.type!=='number'||identity.number!==scope.canvasId)fail();
  if(scope.kind==='assignment'){
    for(const name of ['Do Not Sync','Hidden','In Progress']) {
      const flag=raw.properties[name];
      if(!object(flag)||flag.type!=='checkbox'||typeof flag.checkbox!=='boolean')fail();
    }
  }
  return raw;
}
function subset(actual:unknown,expected:unknown,key='',path=''):boolean{
  if(expected===null||typeof expected!=='object'){
    if(typeof expected==='string'&&typeof actual==='string'&&/\.rich_text\[\]\.text\.link\.url$/.test(path))return equivalentRichTextUrl(expected,actual);
    if(typeof expected==='string'&&typeof actual==='string'&&['start','end'].includes(key)&&/^\d{4}-\d\d-\d\dT/.test(expected)&&Number.isFinite(Date.parse(expected))) return Date.parse(actual)===Date.parse(expected);
    return actual===expected;
  }
  if(Array.isArray(expected))return Array.isArray(actual)&&actual.length===expected.length&&expected.every((x,i)=>subset(actual[i],x,'',path+'[]'));
  return object(actual)&&Object.entries(expected).every(([k,v])=>Object.hasOwn(actual,k)&&subset(actual[k],v,k,path+'.'+k));
}
function text(block:ObjectValue):string{
  const rt=block[block.type]?.rich_text;
  if(!Array.isArray(rt))return '';
  return rt.map(x=>x.plain_text??x.text?.content??'').join('');
}
export interface ConfiguredPageEvidence {
  pageId:string; canvasId:number; profileFingerprint:string; frozen:boolean;
  propertiesDigest:string; humanPropertiesDigest:string; blocksDigest:string; protectedNotesDigest:string;
  historicalActivity: readonly string[];
  rootIds: readonly string[]; detailsIds: readonly string[];
  readRequests: number;
}
export async function retrieveConfiguredPage(provider:Provider,profile:RuntimeProfile,scope:{kind:'assignment'|'course';canvasId:number;pageId:string}):Promise<ObjectValue>{
  try{assertRuntimeProfile(profile);if(provider.profileFingerprint!==profile.fingerprint)fail();return page(await provider.client.pages.retrieve({page_id:notionId(scope.pageId)}),profile,scope);}
  catch{provider.rejectVerification();return fail();}
}
/** Reads one verified page and its full bounded block tree. All nested Notes are
 * covered; large/incomplete trees block acceptance instead of being truncated.
 * A caller must capture pre-write evidence and compare it to post-write evidence.
 * User edits can race reads; a difference blocks acknowledgment, not overwrite. */
async function readEvidence(provider:Provider,profile:RuntimeProfile,
  scope:{kind:'assignment'|'course';canvasId:number;pageId:string}, expectedProperties?:Record<string,unknown>, expectedBody?:{details?:readonly unknown[];activity?:RevisionActivity}){
  assertRuntimeProfile(profile);
  const requestsBefore=provider.state().used;
  if(provider.profileFingerprint!==profile.fingerprint||!Number.isSafeInteger(scope.canvasId)||scope.canvasId<1||!['assignment','course'].includes(scope.kind))fail();
  const raw=await retrieveConfiguredPage(provider,profile,scope);
  if(expectedProperties!==undefined&&!subset(raw.properties,expectedProperties))fail();
  let total=0,rootReadRequests=0;
  const seen=new Set<string>();
  async function children(parentId:string,depth:number):Promise<ObjectValue[]>{
    if(depth>8)fail();
    const blocks:ObjectValue[]=[],cursors=new Set<string>();let cursor:string|undefined;
    for(let pages=0;pages<20;pages++){
      const response=await provider.client.blocks.children.list({block_id:parentId,page_size:100,...(cursor?{start_cursor:cursor}:{})});
      if(depth===0)rootReadRequests++;
      if(!object(response)||!Array.isArray(response.results))fail();
      for(const block of response.results){
        if(!object(block)||block.object!=='block'||typeof block.type!=='string'||typeof block.has_children!=='boolean'||block.archived!==false||block.in_trash!==false||!object(block.parent))fail();
        const id=notionId(block.id),parentType=depth===0?'page_id':'block_id';
        if(block.parent.type!==parentType||notionId(block.parent[parentType])!==parentId||seen.has(id)||++total>500)fail();
        seen.add(id);
        blocks.push({...block,...(block.has_children?{verifiedChildren:await children(id,depth+1)}:{})});
      }
      if(response.has_more===false)return blocks;
      if(typeof response.next_cursor!=='string'||!response.next_cursor||cursors.has(response.next_cursor))fail();
      cursor=response.next_cursor;cursors.add(cursor);
    }
    return fail();
  }
  const frozen=scope.kind==='assignment'&&raw.properties['Do Not Sync'].checkbox===true;
  const blocks=scope.kind==='assignment'&&!frozen?await children(notionId(scope.pageId),0):[];
  const notes=blocks.flatMap((b,i)=>b.type==='heading_2'&&text(b)===NOTES_HEADING?[i]:[]);
  const activity=blocks.flatMap((b,i)=>b.type==='heading_2'&&text(b)===ACTIVITY_HEADING?[i]:[]);
  if(scope.kind==='assignment'&&!frozen&&(notes.length!==1||activity.length>1||activity.length===1&&activity[0]!<=notes[0]!))fail();
  const notesBlocks=scope.kind==='assignment'?blocks.slice(notes[0],activity[0]??blocks.length):[];
  const activityBlocks=activity.length?blocks.slice(activity[0]!+1):[];
  if(expectedBody?.details){
    const details=blocks.flatMap((b,i)=>b.type==='heading_2'&&text(b)===DETAILS_HEADING?[i]:[]);
    if(details.length!==1||notes.length!==1||details[0]!>=notes[0]!)fail();
    const observed=blocks.slice(details[0],notes[0]);
    if(observed.some(b=>b.has_children)||!subset(observed,expectedBody.details))fail();
  }
  if(expectedBody?.activity){
    const matches=blocks.filter(b=>text(b).includes(expectedBody.activity!.marker));
    if(matches.length!==1||!activityBlocks.includes(matches[0]!)||matches[0]!.type!=='paragraph'||matches[0]!.has_children||text(matches[0]!)!==expectedBody.activity.text)fail();
  }
  const detailIndex=blocks.findIndex(b=>b.type==='heading_2'&&text(b)===DETAILS_HEADING);
  const hasDetails=detailIndex>=0&&detailIndex<notes[0]!;
  const detailsAnchor=blocks[(hasDetails?detailIndex:notes[0]??0)-1];
  const detailsAfter=detailsAnchor?notionId(detailsAnchor.id):undefined;
  const result={pageId:notionId(raw.id),canvasId:scope.canvasId,profileFingerprint:profile.fingerprint,
    frozen:scope.kind==='assignment'?raw.properties['Do Not Sync'].checkbox:false,
    propertiesDigest:await digest(raw.properties),humanPropertiesDigest:await digest(scope.kind==='assignment'?['Hidden','In Progress'].map(k=>[k,raw.properties[k].checkbox]):[]),blocksDigest:await digest(blocks),protectedNotesDigest:await digest(notesBlocks),
    historicalActivity:Object.freeze(await Promise.all(activityBlocks.map(b=>digest(b)))),rootIds:Object.freeze(blocks.map(b=>notionId(b.id))),
    detailsIds:Object.freeze(hasDetails?blocks.slice(detailIndex,notes[0]).map(b=>notionId(b.id)):[]),readRequests:provider.state().used-requestsBefore};
  provider.assertOperationComplete();return {evidence:Object.freeze(result),detailsAfter,rootReadRequests};
}
/** Existing history must remain an identical prefix; newly appended Activity is
 * verified separately against the exact pending revision by the runner. */
export function assertPreservedHumanContent(provider:Provider,before:ConfiguredPageEvidence,after:ConfiguredPageEvidence):void{
  try {
  if(provider.profileFingerprint!==before.profileFingerprint||before.frozen!==after.frozen||before.pageId!==after.pageId||before.canvasId!==after.canvasId||before.profileFingerprint!==after.profileFingerprint||before.protectedNotesDigest!==after.protectedNotesDigest||before.humanPropertiesDigest!==after.humanPropertiesDigest||before.historicalActivity.some((hash,i)=>after.historicalActivity[i]!==hash))fail();
  }catch{provider.rejectVerification();fail();}
}

/** Verification failure is sticky in the surrounding provider operation, even
 * when a caller catches this exception; no subsequent receipt may be accepted. */
export async function readConfiguredPageEvidence(provider:Provider,profile:RuntimeProfile,
  scope:{kind:'assignment'|'course';canvasId:number;pageId:string},expectedProperties?:Record<string,unknown>, expectedBody?:{details?:readonly unknown[];activity?:RevisionActivity}):Promise<ConfiguredPageEvidence>{
  return (await readConfiguredPage(provider,profile,scope,expectedProperties,expectedBody)).evidence;
}

/** Return Details planning inputs separately from the digested evidence. */
export async function readConfiguredPage(provider:Provider,profile:RuntimeProfile,
  scope:{kind:'assignment'|'course';canvasId:number;pageId:string},expectedProperties?:Record<string,unknown>,expectedBody?:{details?:readonly unknown[];activity?:RevisionActivity}){
  try{return await readEvidence(provider,profile,scope,expectedProperties,expectedBody);}
  catch{provider.rejectVerification();return fail();}
}
