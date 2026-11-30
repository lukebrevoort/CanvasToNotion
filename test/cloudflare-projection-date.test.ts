import test from 'node:test';
import assert from 'node:assert/strict';
import {notionProjectionDate} from '../src/cloudflare/notion-projection-date.js';
import {configuredCourseProperties,projectConfiguredCourse,projectConfiguredAssignment,reconcileConfiguredCourseReadOnly} from '../src/cloudflare/configured-projection.js';
import {createRuntimeProfile} from '../src/cloudflare/runtime-profile.js';
import {createNotionProvider} from '../src/cloudflare/providers.js';
import {configuredHttp} from './fixtures/configured-http.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
async function fixture(){const profile=await createRuntimeProfile({deploymentId:'date-test',canvasOrigin:'https://school.instructure.com',canvasUserId:123,assignmentsDbId:id(1),assignmentsDsId:id(2),coursesDbId:id(3),coursesDsId:id(4)});const http=configuredHttp(profile);return{profile,...http,provider:()=>createNotionProvider(profile,{notionAccessToken:'fake'},{fetch:http.fetch,requestBudget:50,operationTimeoutMs:20000})};}
const course={canvas_id:7,name:'Synthetic course',course_code:'TEST',term_id:null,start_at:'2020-03-26T16:01:23Z',end_at:null,active:1};
test('explicit projection floors datetime precision while preserving exact date-only, null and canonical source',()=>{
 assert.equal(notionProjectionDate('2020-03-26T16:01:23.999Z'),'2020-03-26T16:01:00.000Z');
 assert.equal(notionProjectionDate('2020-03-26T12:01:23-04:00'),'2020-03-26T16:01:00.000Z');
 assert.equal(notionProjectionDate('1969-12-31T23:59:59Z'),'1969-12-31T23:59:00.000Z');
 assert.equal(notionProjectionDate('2024-02-29'),'2024-02-29');assert.equal(notionProjectionDate(null),null);
 for(const bad of ['2023-02-29','invalid','2020-03-26T16:01:23',''])assert.throws(()=>notionProjectionDate(bad));
});
test('course projection sends minute precision; read-only reconciliation rejects wrong minute and untouched property mismatches',async()=>{
 const f=await fixture(),before=JSON.stringify(course),props=configuredCourseProperties(f.profile,course);
 assert.equal(props.Start.date!.start,'2020-03-26T16:01:00.000Z');assert.equal(JSON.stringify(course),before);
 const projected=await projectConfiguredCourse(f.provider(),f.profile,course);const page=f.pages[projected.pageId];
 assert.equal(page.properties.Start.date.start,'2020-03-26T16:01:00.000Z');
 page.properties.Start.date.start='2020-03-26T16:01:00.000+00:00';f.calls.length=0;
 await reconcileConfiguredCourseReadOnly(f.provider(),f.profile,course);
 assert.ok(f.calls.every(c=>c.method==='GET'||c.method==='POST'&&c.path.endsWith('/query')));
 for(const start of ['2020-03-26T16:02:00Z','2020-03-26T16:01:23Z','2020-03-26']){page.properties.Start.date.start=start;await assert.rejects(reconcileConfiguredCourseReadOnly(f.provider(),f.profile,course));}
 page.properties.Start.date.start='2020-03-26T16:01:00Z';page.properties.Name.title[0].text.content='Wrong';await assert.rejects(reconcileConfiguredCourseReadOnly(f.provider(),f.profile,course));
 assert.equal(JSON.stringify(course),before);
});
test('configured assignment date properties use projection precision without changing exact all-day or source timestamps',async()=>{
 const f=await fixture();const row:any={canvas_id:42,course_id:7,name:'Synthetic assignment',description_html:null,calendar_due_at:'2026-11-04',due_at:'2026-11-05T04:59:59Z',unlock_at:'2026-11-01T10:11:12.345Z',lock_at:'2026-11-06T22:33:59-04:00',submission_types:'[]',is_quiz:0,sub_late:null};
 const before=JSON.stringify(row);const result=await projectConfiguredAssignment(f.provider(),f.profile,{row,pending:{assignment_id:42,revision:id(20),is_new:1,force_details:0,changed_fields:'[]'} as any,coursePageId:id(9),courseLabel:'TEST'});
 const properties=f.pages[result.pageId].properties;
 assert.equal(properties['Due Date'].date.start,'2026-11-04');assert.equal(properties['Unlock Date'].date.start,'2026-11-01T10:11:00.000Z');assert.equal(properties['Lock Date'].date.start,'2026-11-07T02:33:00.000Z');assert.equal(JSON.stringify(row),before);
});
