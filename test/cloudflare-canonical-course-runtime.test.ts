import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

test('actual workerd course prerequisite: verified mapping chain, create/update, uncertain identity/effects and no global success', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'canonical-course-dummy-'));
  const bundle = await build({ entryPoints: ['test/fixtures/cloudflare-canonical-course-worker.ts'], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2023', metafile: true });
  assert.equal(Object.keys(bundle.metafile!.inputs).some(name => /src\/(?:config|store\/db)|node_modules/.test(name)), false);
  let outbound = 0;
  const start = () => new Miniflare({ modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-07-01', host: '127.0.0.1', port: 0,
    outboundService: () => { outbound++; throw Error('No outbound'); }, durableObjects: { COURSE: { className: 'SyntheticCanonicalCourseObject', useSQLite: true } }, durableObjectsPersist: directory });
  let mf = start();
  const restart = async () => { await mf.dispose(); mf = start(); };
  const call = async (name: string, action: string, extra = {}) => { const r = await mf.dispatchFetch(`http://localhost/${name}`, { method: 'POST', body: JSON.stringify({ action, ...extra }) }); return { status: r.status, body: await r.json() as any }; };
  const inspect = async (name: string) => { const r = await call(name, 'inspect'); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.runs[0].status, 'running'); assert.equal(r.body.runs[0].finished_at, null); assert.deepEqual(r.body.pending, [{ assignment_id: 990000020, revision: '11111111-2222-4333-8444-555555555555', is_new: 0, changed_fields: '["sub_score"]', force_details: 0 }]); return r.body; };
  try {
    for (const mode of ['update', 'create']) {
      assert.equal((await call(mode, 'initialize', { mode })).status, 200);
      const first = await call(mode, 'project', { mode }); assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal((await call(mode, 'seal')).status, 409); // Partial observed course coverage cannot be sealed.
      assert.equal(first.body.phase, 'terminal'); assert.equal(first.body.mappings.length, 1); assert.equal(first.body.mappings[0].requestsUsed, 2);
      const verified = await call(mode, 'verify'); assert.equal(verified.status, 200, JSON.stringify(verified.body)); assert.equal(verified.body.forgedRejected, true);
      let state = await inspect(mode); assert.equal(state.journal.active, null); assert.equal(state.journal.generation, 1);
      assert.equal(state.provider.calls[1].method, mode === 'create' ? 'POST' : 'PATCH');
      if (mode === 'update') assert.equal(state.provider.pages.SYNTHETIC_course_page_990000001.properties.User.rich_text[0].text.content, 'USER SENTINEL');
      await restart(); assert.equal((await call(mode, 'verify')).status, 200);
      const second = await call(mode, 'project', { courseId: 990000002 }); assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.equal(second.body.mappings.length, 2); assert.equal((await call(mode, 'verify')).status, 200);
      state = await inspect(mode); assert.equal(state.journal.generation, 2);
      assert.equal((await call(mode, 'seal', { rollback: true })).status, 409);
      const sealed = await call(mode, 'seal'); assert.equal(sealed.status, 200, JSON.stringify(sealed.body));
      assert.equal((await call(mode, 'seal')).status, 409); // Immutable, no replacement.
      assert.equal((await call(mode, 'rehydrate', { reference: { ...sealed.body, artifactDigest: '0'.repeat(64) } })).status, 409);
      if (mode === 'update') { assert.equal((await call(mode, 'change-course')).status, 200); assert.equal((await call(mode, 'rehydrate', { reference: sealed.body })).status, 409); }

      if (mode === 'create') { assert.equal((await call(mode, 'advance')).status, 200); await restart(); assert.equal((await call(mode, 'verify')).status, 409); const restored = await call(mode, 'rehydrate', { reference: sealed.body }); assert.equal(restored.status, 200, JSON.stringify(restored.body)); assert.equal(restored.body.forgedRejected, true); assert.equal(restored.body.mappings.length, 2); assert.equal((await call(mode, 'tamper-artifact')).status, 200); assert.equal((await call(mode, 'rehydrate', { reference: sealed.body })).status, 409); }
      assert.equal((await call(mode, 'tamper')).status, 200); assert.equal((await call(mode, 'verify')).status, 409);
    }
    for (const mode of ['lost', 'lost-create', 'unsettled', 'rollback', 'stale', 'budget', 'ambiguous', 'sync-failure', 'deadline', 'readback']) {
      assert.equal((await call(mode, 'initialize', { mode })).status, 200);
      const result = await call(mode, 'project', { mode }); assert.equal(result.status, 409, `${mode}: ${JSON.stringify(result.body)}`);
      const before = await inspect(mode); assert.equal(before.projection.phase, 'running'); assert.equal(before.projection.mappings.length, mode === 'sync-failure' ? 1 : 0); assert.equal(before.journal.active.phase, 'uncertain'); assert.equal(before.journal.latestTerminal, null);
      assert.equal(before.provider.calls.length, mode === 'ambiguous' || mode === 'budget' ? 1 : 2);
      assert.equal((await call(mode, 'verify')).status, 409);
      await restart(); assert.equal((await call(mode, 'project')).status, 409); const after = await inspect(mode); assert.deepEqual(after, before);
    }
    assert.equal((await call('wrong-label', 'initialize')).status, 200);
    assert.equal((await call('wrong-label', 'project', { mode: 'wrong-label' })).status, 409);
    assert.equal((await inspect('wrong-label')).provider.calls.length, 0);
    assert.equal((await call('empty', 'initialize', { empty: true })).status, 200);
    assert.equal((await call('empty', 'seal')).status, 409);
    assert.equal((await call('empty', 'project')).status, 409);
    const empty = await call('empty', 'inspect'); assert.equal(empty.status, 200); assert.equal(empty.body.provider.calls.length, 0); assert.equal(empty.body.journal.generation, 0); assert.equal(empty.body.runs[0].status, 'running');
    assert.equal(outbound, 0);
  } finally { await mf.dispose(); await fs.rm(directory, { recursive: true, force: true }); }
});
