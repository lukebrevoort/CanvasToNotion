import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

test('dummy bounded wake composition crosses canonical stages and restarts without replay', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'canonical-wake-'));
  const bundle = await build({ entryPoints: ['test/fixtures/cloudflare-canonical-alarm-worker.ts'], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2023', metafile: true });
  assert.equal(Object.keys(bundle.metafile!.inputs).some(name => /src\/(?:config|store\/db)|node_modules/.test(name)), false);
  let outbound = 0;
  const start = () => new Miniflare({ modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-07-01', host: '127.0.0.1', port: 0, outboundService: () => { outbound++; throw Error('External traffic forbidden'); }, durableObjects: { ALARM: { className: 'SyntheticCanonicalAlarmObject', useSQLite: true } }, durableObjectsPersist: directory });
  let mf = start();
  const call = async (name: string, action: string, extra = {}) => { const r = await mf.dispatchFetch(`http://localhost/${name}`, { method: 'POST', body: JSON.stringify({ action, ...extra }) }); return { status: r.status, body: await r.json() as any }; };
  const inspect = async (name: string) => { const result = await call(name, 'inspect'); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; };
  const restart = async () => { await mf.dispose(); mf = start(); };
  try {
    for (const mode of ['normal', 'deferred']) {
      const init = await call(mode, 'initialize', { mode }); assert.equal(init.status, 200, JSON.stringify(init.body));
      let state = await inspect(mode), deliveries = 0;
      const stages = new Set<string>();
      while (state.wake.cycle < 2) {
        const { revision, dueAt, stage } = state.wake; stages.add(stage);
        assert.equal((await call(mode, 'wake', { revision, now: dueAt - 1 })).body, 'ignored');
        const duplicates = await Promise.all([call(mode, 'wake', { revision, now: dueAt }), call(mode, 'wake', { revision, now: dueAt })]);
        assert.deepEqual(duplicates.map(r => r.body).sort(), ['advanced', 'ignored']);
        const result = duplicates.find(r => r.body === 'advanced')!;
        assert.equal(result.status, 200, JSON.stringify({ stage, cycle: state.wake.cycle, result }));
        assert.equal(result.body, 'advanced');
        const after = await inspect(mode);
        assert.equal(after.wake.revision, revision + 1);
        assert.equal((await call(mode, 'wake', { revision, now: after.wake.dueAt })).body, 'ignored');
        assert.deepEqual(await inspect(mode), after);
        await restart(); state = await inspect(mode); assert.deepEqual(state, after);
        assert.ok(++deliveries < 40);
      }
      assert.equal(stages.size, 6);
      assert.equal(state.runs.filter((r: any) => r.status === 'ok').length, 2);
      assert.equal(state.runs.filter((r: any) => r.status === 'running').length, 1);
      assert.equal(state.pending.length, mode === 'deferred' ? 1 : 0);
    }
    assert.equal((await call('actual-alarm', 'initialize')).status, 200);
    assert.equal((await call('actual-alarm', 'arm')).status, 200);
    let delivered = await inspect('actual-alarm');
    const deadline = Date.now() + 5000;
    while (delivered.wake.revision === 0 && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 20)); delivered = await inspect('actual-alarm'); }
    assert.equal(delivered.wake.revision, 1, 'actual workerd alarm dispatch');
    assert.equal((await call('actual-alarm', 'disarm')).status, 200);
    await restart(); assert.equal((await inspect('actual-alarm')).wake.revision, 1);
    assert.equal((await call('interrupted', 'initialize')).status, 200);
    const initial = await inspect('interrupted');
    assert.equal((await call('interrupted', 'wake', { revision: 0, now: initial.wake.dueAt, fault: 'interrupted' })).status, 409);
    await restart(); const blocked = await inspect('interrupted'); assert.equal(blocked.wake.phase, 'running');
    assert.equal((await call('interrupted', 'wake', { revision: 0, now: blocked.wake.dueAt + 1_000_000 })).body, 'ignored');
    assert.deepEqual(await inspect('interrupted'), blocked);
    assert.equal((await call('claim-loss', 'initialize')).status, 200);
    const claimBefore = await inspect('claim-loss');
    assert.equal((await call('claim-loss', 'wake', { revision: 0, now: claimBefore.wake.dueAt, fault: 'wake-sync-loss' })).status, 409);
    await restart(); const claimAfter = await inspect('claim-loss');
    assert.equal(claimAfter.wake.phase, 'running');
    assert.deepEqual(claimAfter.source, claimBefore.source);
    assert.deepEqual(claimAfter.provider, claimBefore.provider);
    assert.equal((await call('claim-loss', 'wake', { revision: 0, now: claimBefore.wake.dueAt + 10000 })).body, 'ignored');
    assert.equal(outbound, 0);
  } finally { await mf.dispose(); await fs.rm(directory, { recursive: true, force: true }); }
});

test('deployable scaffold denies HTTP and enables no triggers', async () => {
  const config = JSON.parse(await fs.readFile('wrangler.dummy.jsonc', 'utf8'));
  assert.equal(config.workers_dev, false); assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes, []); assert.deepEqual(config.triggers.crons, []);
  const bundle = await build({ entryPoints: [config.main], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2023' });
  const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: config.compatibility_date, durableObjects: { SYNC: { className: 'CanvasSyncObject', useSQLite: true } } });
  try { assert.equal((await mf.dispatchFetch('http://localhost/initialize', { method: 'POST' })).status, 404); }
  finally { await mf.dispose(); }
});
