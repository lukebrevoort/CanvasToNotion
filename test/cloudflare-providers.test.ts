import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeProfile, assertRuntimeProfile, notionId } from '../src/cloudflare/runtime-profile.js';
import { createCanvasProvider, createNotionProvider } from '../src/cloudflare/providers.js';
import { assertConfiguredNotionAppendFits } from '../src/cloudflare/provider-notion-core.js';
import { SyntheticJsonTransport } from '../src/cloudflare/transport.js';
const ids = ['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];
const config = {deploymentId:'test-deployment',canvasOrigin:'https://school.instructure.com',canvasUserId:1234,assignmentsDbId:ids[0]!,assignmentsDsId:ids[1]!,coursesDbId:ids[2]!,coursesDsId:ids[3]!};
const opts = (fetch: typeof globalThis.fetch) => ({fetch,requestBudget:10,operationTimeoutMs:1000});
test('profile normalizes UUIDs, captures/fingerprints configuration and refuses structural forgery or drift', async () => {
  const input = {...config}; const p = await createRuntimeProfile(input); input.canvasUserId=99;
  assert.equal(p.canvasUserId,1234); assert.ok(Object.isFrozen(p)); assert.match(p.fingerprint,/^[a-f0-9]{64}$/);
  assert.equal((await createRuntimeProfile({...config})).fingerprint,p.fingerprint);
  assert.notEqual((await createRuntimeProfile({...config,canvasUserId:7})).fingerprint,p.fingerprint);
  assert.throws(()=>assertRuntimeProfile({...p})); assert.throws(()=>assertRuntimeProfile(p,'0'.repeat(64)));
  assert.equal(notionId(ids[0]!.replaceAll('-','')),ids[0]);
  for (const origin of ['http://school.instructure.com','https://school.instructure.com/','https://school.instructure.com:8443','https://canvas.invalid','https://127.0.0.1','https://school.instructure.com/?token=x']) await assert.rejects(createRuntimeProfile({...config,canvasOrigin:origin}));
  await assert.rejects(createRuntimeProfile({...config,secret:'no'} as typeof config));
});
test('separate bearer channels and pinned version; no global fetch, cookies or redirects', async () => {
  const p = await createRuntimeProfile(config); const seen: string[]=[];
  const fake: typeof fetch = async (url,init) => {
    const h=new Headers(init?.headers); assert.equal(init?.redirect,'manual'); assert.equal(init?.credentials,'omit');
    seen.push(String(url));
    if(String(url).startsWith(config.canvasOrigin)){assert.equal(h.get('user-agent'),'CanvasToNotion/2.0 (Cloudflare Worker)');assert.equal(h.get('authorization'),'Bearer fake-canvas-token');assert.equal(h.get('notion-version'),null);return new Response('{"id":1234}');}
    assert.equal(h.get('user-agent'),null);assert.equal(h.get('authorization'),'Bearer fake-notion-token');assert.equal(h.get('notion-version'),'2025-09-03');return Response.json({id:ids[0]});
  };
  const c=createCanvasProvider(p,{canvasAccessToken:'fake-canvas-token'},opts(fake));
  const n=createNotionProvider(p,{notionAccessToken:'fake-notion-token'},opts(fake));
  await c.self(); await n.client.pages.retrieve({page_id:ids[0]}); c.assertOperationComplete();n.assertOperationComplete();
  assert.equal(seen.length,2);assert.equal(n.state().used,1);
  assert.throws(()=>createCanvasProvider(p,{canvasAccessToken:'bad\r\nheader'},opts(fake)));
});
test('Canvas endpoints and pagination cannot change origin/path/filters or inject bearer query', async()=>{
  const p=await createRuntimeProfile(config);let calls=0;
  const c=createCanvasProvider(p,{canvasAccessToken:'fake-canvas'},opts(async()=>{calls++;return Response.json([])}));
  const base=config.canvasOrigin+'/api/v1/courses/7/assignments?per_page=100&order_by=due_at&include=submission&all_dates=true';
  await c.page({kind:'assignments',courseId:7},base+'&page=2');
  for(const url of [base.replace('school.instructure.com','evil.example'),base.replace('/7/','/8/'),base+'&access_token=x',base+'&page=2&page=3',base.replace('per_page=100','per_page=99'),base+'#fragment']) assert.throws(()=>c.page({kind:'assignments',courseId:7},url));
  assert.equal(calls,1);assert.throws(()=>c.submission(-1,2));
});
test('Notion validates real IDs and restricts configured database/data-source targets',async()=>{
  const p=await createRuntimeProfile(config);let calls=0;
  const n=createNotionProvider(p,{notionAccessToken:'fake-notion'},opts(async()=>{calls++;return Response.json({id:ids[0]})}));
  await n.client.pages.create({parent:{database_id:p.assignmentsDbId},properties:{Name:{title:[]}}});
  await assert.rejects(n.client.pages.create({parent:{database_id:p.assignmentsDsId},properties:{}}));
  await assert.rejects(n.client.dataSources.query({data_source_id:p.assignmentsDbId}));
  await assert.rejects(n.client.pages.retrieve({page_id:'dummy-id'}));
  await assert.rejects(n.client.pages.update({page_id:ids[0],properties:{Course:{relation:[{id:'dummy-id'}]}}}));
  assert.equal(calls,1);
});
test('Details preflight matches the serialized append limit including the position envelope', async () => {
  const profile = await createRuntimeProfile(config);
  const after = { type: 'after_block', after_block: { id: profile.assignmentsDbId } };
  const start = { type: 'start' };
  const text = { content: '' };
  const children = [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text }] } }];
  const size = (position: typeof after | typeof start) => Buffer.byteLength(JSON.stringify({ children, position }));
  text.content = 'a'.repeat(65_536 - size(after));
  assertConfiguredNotionAppendFits(children, after);

  let sentBytes = 0;
  const provider = createNotionProvider(profile, { notionAccessToken: 'fake' }, opts(async (_, init) => {
    sentBytes = Buffer.byteLength(String(init?.body));
    return Response.json({ results: [], has_more: false, next_cursor: null });
  }));
  await provider.client.blocks.children.append({ block_id: profile.assignmentsDbId, children, position: after });
  assert.equal(sentBytes, 65_536);
  text.content += 'a';
  assert.throws(() => assertConfiguredNotionAppendFits(children, after));
  assertConfiguredNotionAppendFits(children, start);
});
test('configured transport retains budget/body/redirect/timeout and uncertainty fences',async()=>{
  const p=await createRuntimeProfile(config);
  for(const fake of [async()=>new Response('{}',{status:302}),async()=>new Response('x'.repeat(100))]) {
    const c=createCanvasProvider(p,{canvasAccessToken:'fake'}, {...opts(fake),maxResponseBytes:32});await assert.rejects(c.self());assert.equal(c.state().uncertain,true);await assert.rejects(c.self());
  }
  const budget=createCanvasProvider(p,{canvasAccessToken:'fake'},{...opts(async()=>Response.json({id:1234})),requestBudget:1});await budget.self();await assert.rejects(budget.self());assert.equal(budget.state().used,1);
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);
  const slow=createCanvasProvider(p,{canvasAccessToken:'fake'},{...opts(async()=>{await gate;return Response.json({id:1234})}),timeoutMs:5});
  await assert.rejects(slow.self());assert.equal(slow.state().active,1);assert.throws(()=>slow.assertOperationComplete());release();await slow.settleStartedRequests();assert.equal(slow.state().active,0);assert.equal(slow.state().uncertain,true);
});
test('dummy wrapper still rejects real origin and cannot receive untyped authorization injection',async()=>{
  assert.throws(()=>new SyntheticJsonTransport({syntheticOnly:true,origin:config.canvasOrigin as 'https://canvas.invalid',fetch:async()=>Response.json({}),requestBudget:1}));
  const t=new SyntheticJsonTransport({syntheticOnly:true,origin:'https://canvas.invalid',fetch:async(_,init)=>{assert.equal(new Headers(init?.headers).get('authorization'),null);return Response.json({})},requestBudget:1,authorization:()=> 'Bearer should-not-escape'} as ConstructorParameters<typeof SyntheticJsonTransport>[0]);
  await t.request({url:'https://canvas.invalid/api/v1/courses'});
});
test('self checks configured account and provider clients are frozen',async()=>{
  const p=await createRuntimeProfile(config);
  const c=createCanvasProvider(p,{canvasAccessToken:'fake'},opts(async()=>Response.json({id:99})));
  await assert.rejects(c.self());
  assert.throws(()=>c.assertOperationComplete()); assert.throws(()=>c.page({kind:'courses'}));
  const n=createNotionProvider(p,{notionAccessToken:'fake'},opts(async()=>Response.json({id:ids[0]})));
  assert.ok(Object.isFrozen(n.client));assert.ok(Object.isFrozen(n.client.pages));assert.ok(Object.isFrozen(n.client.blocks.children));
});
test('provider foundation bundles for Worker without Node environment imports',async()=>{
  const {build}=await import('esbuild');
  const output=await build({entryPoints:['src/cloudflare/providers.ts'],bundle:true,platform:'browser',format:'esm',write:false});
  assert.equal(output.outputFiles.length,1);
});

test('malformed Notion success keeps completion fenced after all requests settle', async () => {
  const p = await createRuntimeProfile(config);
  for (const response of [{}, {id:'invalid'}, {results:[{id:'invalid'}],has_more:false,next_cursor:null}]) {
    let calls = 0;
    const n = createNotionProvider(p, {notionAccessToken:'fake'}, opts(async () => {
      calls++; return Response.json(response);
    }));
    const operation = 'results' in response
      ? n.client.dataSources.query({data_source_id:p.assignmentsDsId})
      : n.client.pages.update({page_id:ids[0],properties:{}});
    await assert.rejects(operation, /unresolved/);
    await n.settleStartedRequests();
    assert.equal(n.state().active, 0);
    assert.equal(n.state().uncertain, true);
    assert.throws(() => n.assertOperationComplete());
    await assert.rejects(n.client.pages.retrieve({page_id:ids[0]}));
    assert.equal(calls, 1);
  }
});

test('nested array serialization hooks cannot bypass reference validation', async () => {
  const p = await createRuntimeProfile(config);
  let calls = 0, hooks = 0;
  const n = createNotionProvider(p, {notionAccessToken:'fake'}, opts(async () => {
    calls++; return Response.json({id:ids[0]});
  }));
  const relation = [{id:ids[1]}];
  Object.defineProperty(relation, 'toJSON', {value:() => {
    hooks++; return [{id:'invalid-destination'}];
  }});
  await assert.rejects(n.client.pages.update({page_id:ids[0],properties:{Course:{relation}}}));
  assert.equal(hooks, 0);
  assert.equal(calls, 0);
  n.assertOperationComplete();
});

test('destination and nested accessors are rejected without executing getters', async () => {
  const p = await createRuntimeProfile(config);
  let calls = 0, getters = 0;
  const n = createNotionProvider(p, {notionAccessToken:'fake'}, opts(async () => {
    calls++; return Response.json({id:ids[0]});
  }));
  const accessor = (key:string) => Object.defineProperty({}, key, {
    enumerable:true, get() { getters++; return p.assignmentsDbId; }
  });
  await assert.rejects(n.client.pages.create({parent:accessor('database_id'),properties:{}}));
  await assert.rejects(n.client.dataSources.query(accessor('data_source_id')));
  await assert.rejects(n.client.pages.create(accessor('parent')));
  await assert.rejects(n.client.pages.update({page_id:ids[0],properties:{Course:{relation:[accessor('id')]}}}));
  assert.equal(getters, 0);
  assert.equal(calls, 0);
  n.assertOperationComplete();
});

test('Notion known-object responses must match the requested identity', async () => {
  const p = await createRuntimeProfile(config);
  for (const operation of ['retrieve', 'update', 'delete'] as const) {
    let calls = 0;
    const n = createNotionProvider(p, {notionAccessToken:'fake'}, opts(async () => {
      calls++; return Response.json({id:ids[1]});
    }));
    const result = operation === 'delete'
      ? n.client.blocks.delete({block_id:ids[0]})
      : operation === 'update'
        ? n.client.pages.update({page_id:ids[0],properties:{}})
        : n.client.pages.retrieve({page_id:ids[0]});
    await assert.rejects(result, /unresolved/);
    assert.equal(n.state().uncertain, true);
    assert.throws(() => n.assertOperationComplete());
    await assert.rejects(n.client.pages.retrieve({page_id:ids[0]}));
    assert.equal(calls, 1);
  }
  const n = createNotionProvider(p, {notionAccessToken:'fake'}, opts(async () =>
    Response.json({id:ids[0]!.replaceAll('-', '')})));
  await n.client.pages.retrieve({page_id:ids[0]});
  n.assertOperationComplete();
});
