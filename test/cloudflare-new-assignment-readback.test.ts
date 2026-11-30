import test from 'node:test';
import assert from 'node:assert/strict';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {createNotionProvider} from '../src/cloudflare/providers.js';
import {projectConfiguredAssignment,verifyNewConfiguredAssignmentProjection} from '../src/cloudflare/configured-projection.js';
import {configuredHttp} from './fixtures/configured-http.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
async function fixture(){
 const profile=await createRuntimeProfile({deploymentId:'new-assignment-readback',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)}),http=configuredHttp(profile);
 const input:any={row:{canvas_id:42,course_id:7,name:'Synthetic new assignment',description_html:'<p>Read <a href="https://example.test/file?token=a:b&amp;part=1">one</a> and <a href="https://example.test/file?token=a:b&amp;part=1">two</a>.</p>',submission_types:'[]',is_quiz:0},pending:{assignment_id:42,revision:id(20),is_new:1,force_details:0,changed_fields:'["__new__"]'},coursePageId:id(9),courseLabel:'TEST'};
 const provider=()=>createNotionProvider(profile,{notionAccessToken:'fake'},{fetch:http.fetch,requestBudget:50,operationTimeoutMs:20000});
 const result=await projectConfiguredAssignment(provider(),profile,input);
 const links=http.blocks[result.pageId]!.flatMap(b=>(b[b.type]?.rich_text??[]).filter((r:any)=>r.text?.link).map((r:any)=>r.text.link));
 assert.equal(links.filter(l=>l.url.includes('example.test')).length,2);
 return {profile,input,provider,...http,pageId:result.pageId,links:links.filter(l=>l.url.includes('example.test'))};
}
test('read-only new assignment proof accepts only demonstrated rich-text query encoding and never repeats writes',async()=>{
 const f=await fixture();for(const link of f.links)link.url=link.url.replace('a:b','a%3Ab');
 const before=JSON.stringify({pages:f.pages,blocks:f.blocks});f.calls.length=0;
 const result=await verifyNewConfiguredAssignmentProjection(f.provider(),f.profile,f.input);
 assert.equal(result.pushed,true);assert.equal(result.pageId,f.pageId);assert.equal(JSON.stringify({pages:f.pages,blocks:f.blocks}),before);
 assert.ok(f.calls.every(c=>c.method==='GET'||c.method==='POST'&&c.path.endsWith('/query')));
 for(const url of ['https://other.test/file?token=a%3Ab&part=1','https://example.test/%66ile?token=a%3Ab&part=1','https://example.test/file?part=1&token=a%3Ab','https://example.test/file?token=a%3Ab&part=1#extra','https://example.test/file?token=%FF&part=1']){
  f.links[0].url=url;await assert.rejects(verifyNewConfiguredAssignmentProjection(f.provider(),f.profile,f.input));
 }
});
test('new assignment proof refuses frozen, nonnew, missing or mismatched pages and retains exact ordinary URL properties',async()=>{
 const f=await fixture();const page=f.pages[f.pageId];
 await assert.rejects(verifyNewConfiguredAssignmentProjection(f.provider(),f.profile,{...f.input,pending:{...f.input.pending,is_new:0}}));
 page.properties['Do Not Sync'].checkbox=true;await assert.rejects(verifyNewConfiguredAssignmentProjection(f.provider(),f.profile,f.input));page.properties['Do Not Sync'].checkbox=false;
 page.properties['Canvas URL'].url+='?encoding=changed';await assert.rejects(verifyNewConfiguredAssignmentProjection(f.provider(),f.profile,f.input));
 delete f.pages[f.pageId];await assert.rejects(verifyNewConfiguredAssignmentProjection(f.provider(),f.profile,f.input));
});
