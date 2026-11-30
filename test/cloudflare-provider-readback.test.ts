import test from 'node:test';
import assert from 'node:assert/strict';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {createNotionProvider} from '../src/cloudflare/providers.js';
import {readConfiguredPageEvidence,assertPreservedHumanContent} from '../src/cloudflare/provider-readback.js';
import {NOTES_HEADING,ACTIVITY_HEADING} from '../src/notion/blocks.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const config={deploymentId:'readback',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)};
const scope={kind:'assignment' as const,canvasId:42,pageId:id(5)};
function block(n:number,type:string,content:string,parentId=id(5),has_children=false){return {object:'block',id:id(n),type,has_children,archived:false,in_trash:false,parent:{type:parentId===id(5)?'page_id':'block_id',[parentId===id(5)?'page_id':'block_id']:parentId},[type]:{rich_text:[{type:'text',text:{content},plain_text:content}]}};}
async function fixture(){
  const profile=await createRuntimeProfile(config);
  const page:any={object:'page',id:id(5),archived:false,in_trash:false,parent:{type:'data_source_id',data_source_id:id(2)},properties:{AssignmentID:{type:'number',number:42},'Do Not Sync':{type:'checkbox',checkbox:false},Hidden:{type:'checkbox',checkbox:true},'In Progress':{type:'checkbox',checkbox:false},Name:{type:'title',title:[{type:'text',text:{content:'New title'},plain_text:'New title'}]}}};
  const roots:any[]=[block(6,'heading_2',NOTES_HEADING),block(7,'paragraph','private note',id(5),true),block(8,'heading_2',ACTIVITY_HEADING),block(9,'paragraph','historical activity')];
  const nested:any[]=[block(10,'paragraph','nested note',id(7))];
  let calls=0;
  const provider=()=>createNotionProvider(profile,{notionAccessToken:'fake-readback'},{requestBudget:20,operationTimeoutMs:10000,fetch:async(url,init)=>{
    calls++;assert.equal(init?.method,'GET');
    const path=new URL(String(url)).pathname;
    if(path===`/v1/pages/${id(5)}`)return Response.json(page);
    return Response.json({results:path===`/v1/blocks/${id(5)}/children`?roots:nested,has_more:false,next_cursor:null});
  }});
  return {profile,page,roots,nested,provider,calls:()=>calls};
}
test('real-provider readback validates identity, destination and properties while covering nested Notes and history',async()=>{
  const f=await fixture();
  const before=await readConfiguredPageEvidence(f.provider(),f.profile,scope,{Name:{title:[{text:{content:'New title'}}]}});
  assert.equal(f.calls(),3);assert.equal(before.frozen,false);assert.equal(before.historicalActivity.length,1);
  f.roots.push(block(11,'paragraph','new exact revision activity'));
  const after=await readConfiguredPageEvidence(f.provider(),f.profile,scope);
  assertPreservedHumanContent(f.provider(),before,after);
  f.nested[0].paragraph.rich_text[0].text.content='changed note';
  await assert.rejects(async()=>assertPreservedHumanContent(f.provider(),before,await readConfiguredPageEvidence(f.provider(),f.profile,scope)));
});
test('missing or malformed freeze evidence, foreign parent, identity mismatch and archived pages cannot count as verified',async()=>{
  for(const mutate of [
    (p:any)=>{delete p.properties['Do Not Sync'];},
    (p:any)=>{p.properties['Do Not Sync'].checkbox='false';},
    (p:any)=>{p.properties.AssignmentID.number=43;},
    (p:any)=>{p.parent.data_source_id=id(4);},
    (p:any)=>{p.archived=true;},
    (p:any)=>{delete p.in_trash;},
  ]){const f=await fixture();mutate(f.page);const provider=f.provider();await assert.rejects(readConfiguredPageEvidence(provider,f.profile,scope));assert.equal(f.calls(),1);assert.throws(()=>provider.assertOperationComplete());await assert.rejects(provider.client.pages.retrieve({page_id:scope.pageId}));assert.equal(f.calls(),1);}
  const f=await fixture();await assert.rejects(readConfiguredPageEvidence(f.provider(),f.profile,scope,{Name:{title:[{text:{content:'wrong title'}}]}}));
});
test('history edits, manual override changes and ambiguous sections fail preservation checks',async()=>{
  const f=await fixture(),before=await readConfiguredPageEvidence(f.provider(),f.profile,scope);
  f.page.properties.Hidden.checkbox=false;
  assert.throws(()=>assertPreservedHumanContent(f.provider(),before,{...before,humanPropertiesDigest:'different'}));
  assert.throws(()=>assertPreservedHumanContent(f.provider(),before,{...before,historicalActivity:[]}));
  f.roots.push(block(11,'heading_2',NOTES_HEADING));
  await assert.rejects(readConfiguredPageEvidence(f.provider(),f.profile,scope));
});
test('shared provider request budget includes all verification reads and prevents unbounded traversal',async()=>{
  const f=await fixture();let calls=0;
  const provider=createNotionProvider(f.profile,{notionAccessToken:'fake'},{requestBudget:1,operationTimeoutMs:10000,fetch:async()=>{calls++;return Response.json(f.page);}});
  await assert.rejects(readConfiguredPageEvidence(provider,f.profile,scope));
  assert.equal(calls,1);assert.throws(()=>provider.assertOperationComplete());
});


test('freeze changes and preservation failures permanently fence the provider',async()=>{
  const f=await fixture();const before=await readConfiguredPageEvidence(f.provider(),f.profile,scope);
  for(const change of [{frozen:true},{protectedNotesDigest:'different'},{historicalActivity:[]}]){
    const provider=f.provider();
    assert.throws(()=>assertPreservedHumanContent(provider,before,{...before,...change}));
    assert.throws(()=>provider.assertOperationComplete());
    const count=f.calls();await assert.rejects(provider.client.pages.retrieve({page_id:scope.pageId}));assert.equal(f.calls(),count);
  }
  const provider=f.provider();assert.throws(()=>assertPreservedHumanContent(provider,{...before,frozen:true},before));assert.throws(()=>provider.assertOperationComplete());
});

test('expected Details and exact revision Activity must be present before accepting projection evidence',async()=>{
  const f=await fixture();const {DETAILS_HEADING}=await import('../src/notion/blocks.js');
  const details=[block(12,'heading_2',DETAILS_HEADING),block(13,'paragraph','source details')];
  f.roots.unshift(...details);
  const activity={marker:'[assignment=42;revision=example]',text:'Canvas recovery [assignment=42;revision=example] changed: name'};
  f.roots.push(block(14,'paragraph',activity.text));
  const expected=structuredClone({details:details.map(({type,...b})=>({type,[type]:b[type]})),activity});
  await readConfiguredPageEvidence(f.provider(),f.profile,scope,undefined,expected);
  const provider=f.provider();await assert.rejects(readConfiguredPageEvidence(provider,f.profile,scope,undefined,{...expected,activity:{...activity,text:activity.text+' wrong'}}));assert.throws(()=>provider.assertOperationComplete());
  f.roots[1].paragraph.rich_text[0].text.content='wrong body';
  await assert.rejects(readConfiguredPageEvidence(f.provider(),f.profile,scope,undefined,expected));
});
