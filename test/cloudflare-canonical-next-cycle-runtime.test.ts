import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const workingTables = ['synthetic_canonical_coverage_outcomes_v1', 'synthetic_canonical_coverage_entries_v1', 'synthetic_canonical_coverage_v1', 'synthetic_canonical_course_projection_v1', 'synthetic_canonical_course_artifact_v1', 'synthetic_canonical_projection_v1'];
const changedTables = new Set([...workingTables, 'synthetic_canonical_cycle_v1', 'synthetic_canonical_cycle_archive_v1', 'synthetic_compact_journal_v2', 'synthetic_compact_coordinator_v2', 'sync_runs']);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('actual workerd admits next dummy cycle only through exact terminal empty generation and atomic ready hook', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'canonical-next-cycle-dummy-'));
  const bundle = await build({ entryPoints: ['test/fixtures/cloudflare-canonical-next-cycle-worker.ts'], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2023', metafile: true });
  assert.equal(Object.keys(bundle.metafile!.inputs).some(name => /src\/(?:config|store\/db)|node_modules/.test(name)), false);
  let outbound = 0;
  const start = () => new Miniflare({ modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-07-01', host: '127.0.0.1', port: 0,
    outboundService: () => { outbound++; throw Error('Real outbound forbidden'); }, durableObjects: { NEXT: { className: 'SyntheticCanonicalNextCycleObject', useSQLite: true } }, durableObjectsPersist: directory });
  let mf = start();
  const restart = async () => { await mf.dispose(); mf = start(); };
  const call = async (name: string, action: string, extra = {}) => { const response = await mf.dispatchFetch(`http://localhost/${name}`, { method: 'POST', body: JSON.stringify({ action, ...extra }) }); return { status: response.status, body: await response.json() as any }; };
  const inspect = async (name: string) => { const result = await call(name, 'inspect-all'); assert.equal(result.status, 200, `${name}: ${JSON.stringify(result.body.state ?? result.body).slice(0,500)}`); return result.body; };
  const initialize = async (name: string, mode = 'normal') => {
    for (const [action, extra] of [['initialize', { mode }], ['project', { finalize: true }], ['seed-preserved', {}]] as const) {
      const result = await call(name, action, extra); assert.equal(result.status, 200, `${name}/${action}: ${JSON.stringify(result.body)}`);
    }
    const before = await inspect(name); assert.equal(before.state.source.phase, 'finalized'); assert.equal(before.state.gate.phase, 'ready'); return before;
  };
  const verifySuccessor = (before: any, after: any, full = false) => {
    const old = before.state, next = after.state;
    assert.equal(next.source.cycleId, 'SYNTHETIC_next'); assert.equal(next.source.phase, 'me'); assert.equal(next.source.status, 'ready'); assert.equal(next.source.revision, 0);
    assert.notEqual(next.source.runId, old.source.runId); assert.equal(next.source.startedAt, '2026-11-04T03:00:00.000Z');
    assert.equal(next.source.full, full); assert.equal(next.source.since, full ? null : old.watermark);
    assert.equal(next.watermark, old.watermark, 'starting a cycle must not move successful watermark');
    assert.deepEqual(next.validatedSource, next.source);
    assert.equal(next.runs.length, old.runs.length + 1);
    assert.deepEqual(next.runs.filter((r: any) => r.id !== next.source.runId), old.runs);
    const run = next.runs.find((r: any) => r.id === next.source.runId); assert.equal(run.status, 'running'); assert.equal(run.finished_at, null); assert.equal(run.started_at, next.source.startedAt);
    assert.deepEqual(next.pending, old.pending); assert.deepEqual(next.provider, old.provider); assert.deepEqual(next.meta, old.meta);
    for (const [table, rows] of Object.entries(before.tables)) if (!changedTables.has(table)) assert.deepEqual(after.tables[table], rows, `${table} must be preserved exactly`);
    for (const table of workingTables) { assert.ok(before.tables[table].length > 0, `${table} had terminal evidence`); assert.deepEqual(after.tables[table], [], `${table} only verified terminal rows cleared`); }
    assert.ok(after.tables.synthetic_canonical_cycle_archive_v1.length > 0, 'prior finalized source archived');
    assert.equal(next.gate.phase, 'ready'); assert.equal(next.gate.active, null); assert.equal(next.journal.active, null);
    assert.equal(next.journal.generation, old.journal.generation + 1); assert.equal(next.gate.generation, next.journal.generation);
    assert.equal(next.gate.ready.reference.journalRootDigest, next.journal.rootDigest); assert.deepEqual(next.gate.ready.terminal, next.journal.latestTerminal);
    assert.equal(next.journal.latestTerminal.receiptDigest, hash([]), 'transition has zero effects');
    assert.equal(next.journal.latestTerminal.generation, old.journal.generation);
    assert.equal(next.journal.latestTerminal.rootDigest, hash({ schema: 'synthetic-compact-v2', previousRoot: old.journal.rootDigest, terminal: (({ rootDigest, ...summary }: any) => summary)(next.journal.latestTerminal) }));
  };
  try {
    for (const mode of ['normal', 'deferred', 'full']) {
      const before = await initialize(mode, mode === 'deferred' ? 'deferred' : 'normal');
      const result = await call(mode, 'next', { full: mode === 'full' }); assert.equal(result.status, 200, JSON.stringify(result.body));
      const after = await inspect(mode); verifySuccessor(before, after, mode === 'full');
      if (mode === 'deferred') assert.equal(after.state.pending.length, 1);
      await restart(); assert.deepEqual(await inspect(mode), after);
      assert.equal((await call(mode, 'next')).status, 409, 'duplicate cannot create another run'); assert.deepEqual(await inspect(mode), after);
    }
    // Finish a second real canonical cycle in the same storage, proving cleared
    // working tables are reusable and deferred work is retried, not forgotten.
    const secondStart = await inspect('deferred');
    let step = await call('deferred', 'continue-pipeline'); assert.equal(step.status, 200, JSON.stringify(step.body));
    const secondSource = await inspect('deferred'); assert.equal(secondSource.state.source.phase, 'source_complete');
    assert.equal(secondSource.state.watermark, secondStart.state.watermark);
    assert.equal(secondSource.state.pending.length, 2);
    step = await call('deferred', 'second-project'); assert.equal(step.status, 200, JSON.stringify(step.body));
    const secondDone = await inspect('deferred');
    assert.equal(secondDone.state.source.phase, 'finalized'); assert.equal(secondDone.state.source.runId, secondStart.state.source.runId);
    assert.equal(secondDone.state.watermark, secondStart.state.source.startedAt);
    assert.equal(secondDone.state.pending.length, 0); assert.equal(secondDone.state.source.finalization.changesPushed, 2);
    assert.equal(secondDone.state.runs.filter((r: any) => r.status === 'ok').length, 2);
    assert.deepEqual(secondDone.state.runs.filter((r: any) => r.id !== secondStart.state.source.runId), secondStart.state.runs.filter((r: any) => r.id !== secondStart.state.source.runId));
    assert.deepEqual(secondDone.tables.synthetic_auth_state, secondStart.tables.synthetic_auth_state);
    await restart(); assert.deepEqual(await inspect('deferred'), secondDone);
    assert.equal((await call('deferred', 'next', { expectedGeneration: 2, cycleId: 'SYNTHETIC_third' })).status, 409);
    assert.deepEqual(await inspect('deferred'), secondDone);
    step = await call('deferred', 'next', { cycleId: 'SYNTHETIC_third' }); assert.equal(step.status, 200, JSON.stringify(step.body));
    const third = await inspect('deferred'); assert.equal(third.state.source.cycleId, 'SYNTHETIC_third');
    const archive = JSON.parse(third.tables.synthetic_canonical_cycle_archive_v1[0].document);
    assert.equal(archive.completedCycles, 2); assert.equal(archive.latest.runId, secondDone.state.source.runId);
    assert.equal(third.tables.synthetic_canonical_cycle_archive_v1.length, 1, 'archive remains bounded');
    assert.equal(third.state.source.since, secondDone.state.watermark);
    for (const fault of ['forged', 'cross-storage', 'outside-hook', 'stale', 'changed-auth', 'changed-auth-envelope', 'changed-assignment', 'rollback', 'thenable']) {
      const before = await initialize(fault);
      const refused = await call(fault, 'next', { fault }); assert.equal(refused.status, 409, `${fault}: ${JSON.stringify(refused.body)}`);
      const after = await inspect(fault); assert.equal(after.state.source.cycleId, before.state.source.cycleId); assert.equal(after.state.source.phase, 'finalized');
      assert.deepEqual(after.state.runs, before.state.runs); assert.equal(after.state.watermark, before.state.watermark); assert.deepEqual(after.state.provider, before.state.provider);
      for (const table of workingTables) assert.deepEqual(after.tables[table], before.tables[table], `${fault}: no cleanup on failure`);
      await restart(); assert.deepEqual(await inspect(fault), after);
      const retry = await call(fault, 'next');
      if (fault !== 'outside-hook') assert.equal(retry.status, 409, `${fault}: unresolved evidence must not admit another cycle`);
    }
    for (const fault of ['active', 'uncertain', 'unmatched-running', 'auth-uncertain', 'working-unresolved']) {
      const before = await initialize(fault); assert.equal((await call(fault, 'next', { fault })).status, 409, fault);
      const after = await inspect(fault); assert.equal(after.state.source.cycleId, before.state.source.cycleId); assert.equal(after.state.watermark, before.state.watermark); assert.deepEqual(after.state.provider, before.state.provider);
      for (const table of workingTables) {
        if (fault === 'working-unresolved' && table === 'synthetic_canonical_projection_v1') {
          const expected = JSON.parse(before.tables[table][0].document); expected.phase = 'running';
          assert.deepEqual(JSON.parse(after.tables[table][0].document), expected);
        } else assert.deepEqual(after.tables[table], before.tables[table]);
      }
    }
    for (const args of [{ expectedGeneration: 0 }, { authGeneration: 1 }, { cycleId: 'SYNTHETIC_cycle' }]) {
      const name = `wrong-${Object.keys(args)[0]}`, before = await initialize(name);
      assert.equal((await call(name, 'next', args)).status, 409); assert.deepEqual(await inspect(name), before);
    }
    await initialize('expired-auth'); assert.equal((await call('expired-auth', 'expire-auth')).status, 200);
    const expiredBefore = await inspect('expired-auth');
    assert.equal((await call('expired-auth', 'next')).status, 200, 'auth metadata readiness does not claim unexpired tokens');
    const expiredAfter = await inspect('expired-auth'); verifySuccessor(expiredBefore, expiredAfter);
    const refusedExpired = await call('expired-auth', 'continue-pipeline'); assert.equal(refusedExpired.status, 409);
    assert.deepEqual((await inspect('expired-auth')).state.provider.calls, expiredAfter.state.provider.calls, 'actual auth use rejects expired token before provider dispatch');
    const before = await initialize('sync-loss', 'deferred');
    assert.equal((await call('sync-loss', 'next', { fault: 'sync-loss' })).status, 409);
    await restart(); const after = await inspect('sync-loss'); verifySuccessor(before, after);
    assert.equal((await call('sync-loss', 'next')).status, 409); assert.deepEqual(await inspect('sync-loss'), after);
    assert.equal(outbound, 0);
  } finally { await mf.dispose(); await fs.rm(directory, { recursive: true, force: true }); }
});
