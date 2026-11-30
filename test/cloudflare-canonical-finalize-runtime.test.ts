import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

test('actual workerd canonical cycle finalization atomically couples watermark and ready', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'canonical-finalize-dummy-'));
  const bundle = await build({ entryPoints: ['test/fixtures/cloudflare-canonical-finalize-worker.ts'], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2023', metafile: true });
  assert.equal(Object.keys(bundle.metafile!.inputs).some(name => /src\/(?:config|store\/db)|node_modules/.test(name)), false);
  let outbound = 0;
  const start = () => new Miniflare({ modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-07-01', host: '127.0.0.1', port: 0,
    outboundService: () => { outbound++; throw Error('Real outbound forbidden'); }, durableObjects: { FINAL: { className: 'SyntheticCanonicalFinalizeObject', useSQLite: true } }, durableObjectsPersist: directory });
  let mf = start(); const restart = async () => { await mf.dispose(); mf = start(); };
  const call = async (name: string, action: string, extra = {}) => { const r = await mf.dispatchFetch(`http://localhost/${name}`, { method: 'POST', body: JSON.stringify({ action, ...extra }) }); return { status: r.status, body: await r.json() as any }; };
  const inspect = async (name: string) => { const r = await call(name, 'inspect'); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const running = (state: any) => { assert.equal(state.runs.length, 1); assert.equal(state.runs[0].status, 'running'); assert.equal(state.runs[0].finished_at, null); assert.equal(state.watermark, null); assert.equal(state.source.phase, 'source_complete'); };
  const final = (state: any, deferred: number) => { assert.equal(state.runs.length, 1); assert.equal(state.runs[0].status, 'ok'); assert.ok(state.runs[0].finished_at); assert.equal(state.watermark, state.runs[0].started_at); assert.equal(state.source.phase, 'finalized'); assert.equal(state.gate.phase, 'ready'); assert.equal(state.gate.active, null); assert.equal(state.journal.active, null); assert.equal(state.gate.ready.reference.journalRootDigest, state.journal.rootDigest); assert.equal(state.pending.length, deferred); assert.deepEqual(state.validatedSource, state.source); assert.equal(state.source.finalization.deferred, deferred); assert.equal(state.source.finalization.changesPushed, 2 - deferred); assert.equal(state.runs[0].changes_pushed, 2 - deferred); assert.equal(state.source.revision, state.source.finalization.sourceRevision + 1); assert.deepEqual(state.source.finalization.ready, state.gate.ready); };
  try {
    for (const mode of ['normal', 'deferred', 'empty-final-batch']) {
      const initialized = await call(mode, 'initialize', { mode }); assert.equal(initialized.status, 200, JSON.stringify(initialized.body));
      running(await inspect(mode));
      let callsBefore = 0;
      if (mode !== 'normal') {
        const partial = await call(mode, 'project', { limit: mode === 'deferred' ? 1 : 2 }); assert.equal(partial.status, 200, JSON.stringify(partial.body));
        const mid = await inspect(mode); running(mid); callsBefore = mid.provider.calls.length;
        assert.equal(mid.gate.phase, 'ready'); assert.equal(mid.pending.length, mode === 'deferred' ? 2 : 0);
        await restart(); running(await inspect(mode));
      }
      const result = await call(mode, 'project', { finalize: true }); assert.equal(result.status, 200, JSON.stringify(result.body));
      const before = await inspect(mode); final(before, mode === 'deferred' ? 1 : 0);
      if (mode === 'empty-final-batch') assert.equal(before.provider.calls.length, callsBefore);
      await restart(); const after = await inspect(mode); assert.deepEqual(after, before); final(after, mode === 'deferred' ? 1 : 0);
      assert.equal((await call(mode, 'source-step')).status, 409); assert.equal((await call(mode, 'source-retry')).status, 409);
      assert.equal((await call(mode, 'project', { finalize: true })).status, 409); assert.deepEqual(await inspect(mode), before);
    }
    for (const fault of ['wrong-reference', 'stale', 'cross-storage', 'forged', 'outside-hook', 'async', 'thenable', 'rollback']) {
      assert.equal((await call(fault, 'initialize')).status, 200);
      const before = await inspect(fault);
      const refused = await call(fault, 'project', { finalize: true, fault }); assert.equal(refused.status, 409, `${fault}: ${JSON.stringify(refused.body)}`);
      const after = await inspect(fault); running(after); assert.notEqual(after.gate.phase, fault === 'async' ? 'uncertain' : 'ready');
      if (fault === 'async') { assert.deepEqual(after.provider, before.provider); assert.equal(after.journal.generation, 1); }
      await restart(); const fresh = await inspect(fault); running(fresh); assert.deepEqual(fresh, after);
      if (fault !== 'async') { assert.equal((await call(fault, 'project', { finalize: true })).status, 409); assert.deepEqual((await inspect(fault)).provider, after.provider); }
    }
    assert.equal((await call('sync-loss', 'initialize')).status, 200);
    assert.equal((await call('sync-loss', 'project', { finalize: true, fault: 'sync-loss' })).status, 409);
    await restart(); const coherent = await inspect('sync-loss'); final(coherent, 0);
    assert.equal((await call('sync-loss', 'source-step')).status, 409); assert.equal((await call('sync-loss', 'project', { finalize: true })).status, 409);
    assert.equal((await call('lineage-gap', 'initialize')).status, 200);
    assert.equal((await call('lineage-gap', 'unrelated-generation')).status, 200);
    const gap = await call('lineage-gap', 'project', { finalize: true });
    assert.equal(gap.status, 409); assert.match(gap.body.diagnostic, /prepare:.*finalization: journal/);
    const gapState = await inspect('lineage-gap'); running(gapState); assert.equal(gapState.gate.phase, 'uncertain'); assert.equal(gapState.journal.generation, 3); assert.equal(gapState.pending.length, 0);
    await restart(); assert.deepEqual(await inspect('lineage-gap'), gapState);
    assert.equal((await call('lineage-gap', 'project', { finalize: true })).status, 409); assert.deepEqual((await inspect('lineage-gap')).provider, gapState.provider);
    assert.equal(outbound, 0);
  } finally { await mf.dispose(); await fs.rm(directory, { recursive: true, force: true }); }
});
