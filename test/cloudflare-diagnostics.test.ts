import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { SyntheticRunnerDiagnostics, RunnerDiagnosticError, FailureLatch, sanitizedDiagnosticCheckpoint, type DiagnosticCheckpoint } from '../src/cloudflare/diagnostics.js';
import { SyntheticJsonTransport, SyntheticTransportError } from '../src/cloudflare/transport.js';
import { CanonicalProjectionError } from '../src/cloudflare/canonical-project.js';
import type { DurableSqlStorage } from '../src/cloudflare/sqlite-storage.js';
const secret = 'SYNTHETIC_SECRET_CANARY_url_header_payload_token_message_stack';
const checkpoint = (changes: Partial<DiagnosticCheckpoint> = {}): DiagnosticCheckpoint => ({ runId: 1, sourceRevision: 1, generation: 1, component: 'source', phase: 'admitted', operationIndex: null, operationsPlanned: 0, requestsKnown: 0, requestsReserved: 3, projected: 0, deferred: 0, elapsedMs: 0, failure: null, ...changes });
function fixture(sync: () => Promise<void> = async () => {}) {
  const db = new Database(':memory:');
  const storage: DurableSqlStorage = { sql: { exec(query, ...bindings) { const s = db.prepare(query); const rows = s.reader ? s.all(...bindings) : (s.run(...bindings), []); return { toArray: () => rows as any }; } }, transactionSync: callback => db.transaction(callback)(), sync };
  return { db, storage, diagnostics: new SyntheticRunnerDiagnostics(storage, { syntheticOnly: true }) };
}
const code = (name: RunnerDiagnosticError['code']) => (e: unknown) => e instanceof RunnerDiagnosticError && e.code === name;

test('diagnostic checkpoints reject arbitrary data and accessors without invoking them', () => {
  let reads = 0;
  for (const field of Object.keys(checkpoint())) {
    const value = checkpoint();
    Object.defineProperty(value, field, { enumerable: true, get() { reads++; throw Error(secret); } });
    assert.throws(() => sanitizedDiagnosticCheckpoint(value), code('invalid'));
  }
  for (const value of [ { ...checkpoint(), url: secret }, { ...checkpoint(), toJSON() { reads++; return secret; } }, { ...checkpoint(), phase: secret }, { ...checkpoint(), runId: -0 }, { ...checkpoint(), requestsReserved: 51 }, { ...checkpoint(), operationIndex: 1 }, { ...checkpoint(), requestsKnown: Number.MAX_SAFE_INTEGER }, { ...checkpoint(), failure: { component: 'transport', code: secret, httpStatusClass: null } } ]) assert.throws(() => sanitizedDiagnosticCheckpoint(value), code('invalid'));
  assert.equal(reads, 0);
});

test('failure latch preserves first typed error, ignores secrets and hostile accessors', () => {
  const latch = new FailureLatch();
  const original = new SyntheticTransportError('response', 'write', 503); original.message = secret; original.stack = secret;
  assert.deepEqual(latch.capture(original), { component: 'transport', code: 'response', httpStatusClass: 5 });
  assert.equal(latch.capture(new CanonicalProjectionError('uncertain')).code, 'response');
  const copy = latch.inspect()!; copy.code = 'invalid'; assert.equal(latch.inspect()!.code, 'response');
  assert.ok(!JSON.stringify(latch.inspect()).includes(secret));
  let reads = 0;
  const hostile = new SyntheticTransportError('response');
  Object.defineProperty(hostile, 'code', { get() { reads++; throw Error(secret); } });
  assert.equal(new FailureLatch().capture(hostile).code, 'internal_unknown');
  assert.equal(new FailureLatch().capture(new Proxy({}, { getPrototypeOf() { throw Error(secret); } })).code, 'internal_unknown');
  assert.equal(new FailureLatch().capture({ code: 'response', name: 'SyntheticTransportError', message: secret }).code, 'internal_unknown');
  assert.equal(reads, 0);
});

test('diagnostic rows are bounded, sequence checked, and expose honest interruption ranges', async () => {
  const f = fixture(); try {
    assert.deepEqual(f.diagnostics.inspect(), { current: null, previousTerminal: null, requestRange: null });
    const initial = await f.diagnostics.commit(0, checkpoint()); assert.equal(initial.sequence, 1);
    assert.deepEqual(f.diagnostics.inspect().requestRange, { minimum: 0, maximum: 3, exact: false });
    await assert.rejects(f.diagnostics.commit(0, checkpoint()), code('stale'));
    await assert.rejects(f.diagnostics.commit(1, checkpoint({ requestsKnown: 4 })), code('invalid'));
    await f.diagnostics.commit(1, checkpoint({ phase: 'acknowledged', requestsKnown: 2, requestsReserved: 0, elapsedMs: 5 }));
    assert.deepEqual(f.diagnostics.inspect().requestRange, { minimum: 2, maximum: 2, exact: true });
    await assert.rejects(f.diagnostics.commit(2, checkpoint({ requestsKnown: 3, elapsedMs: 5 })), code('invalid'));
    for (const row of f.db.prepare('SELECT document FROM synthetic_runner_diagnostics_v1').all() as { document: string }[]) { assert.ok(Buffer.byteLength(row.document) <= 2048); assert.ok(!row.document.includes(secret)); }
  } finally { f.db.close(); }
});

test('terminal transition and rotation require proof, unresolved attempts cannot rotate away', async () => {
  const f = fixture(); try {
    await f.diagnostics.commit(0, checkpoint());
    const terminal = checkpoint({ component: 'finalizer', phase: 'cycle_terminal', requestsKnown: 2, requestsReserved: 0 });
    await assert.rejects(f.diagnostics.commit(1, terminal), code('terminal'));
    await assert.rejects(f.diagnostics.commit(1, terminal, () => false), code('terminal'));
    assert.equal(f.diagnostics.inspect().current!.sequence, 1);
    await f.diagnostics.commit(1, terminal, record => record.phase === 'cycle_terminal');
    await assert.rejects(f.diagnostics.commit(2, checkpoint({ runId: 2 })), code('terminal'));
    await f.diagnostics.commit(2, checkpoint({ runId: 2 }), () => true);
    assert.equal(f.diagnostics.inspect().previousTerminal!.runId, 1);
    await f.diagnostics.commit(3, checkpoint({ runId: 2, phase: 'unresolved', failure: { component: 'transport', code: 'timeout', httpStatusClass: null } }));
    await assert.rejects(f.diagnostics.commit(4, checkpoint({ runId: 3 }), () => true), code('blocked'));
    assert.equal(f.diagnostics.inspect().current!.runId, 2); assert.equal(f.diagnostics.inspect().previousTerminal!.runId, 1);
    assert.equal((f.db.prepare('SELECT count(*) AS n FROM synthetic_runner_diagnostics_v1').get() as any).n, 2);
  } finally { f.db.close(); }
});

test('staging rolls back with outer same-storage transaction; callbacks cannot reenter', () => {
  const f = fixture(); try {
    f.diagnostics.assertStorage(f.storage);
    assert.throws(() => f.diagnostics.assertStorage({ ...f.storage }), code('invalid'));
    assert.throws(() => f.storage.transactionSync(() => { f.diagnostics.stage(0, checkpoint()); throw Error('rollback'); }), /rollback/);
    assert.equal(f.diagnostics.inspect().current, null);
    f.diagnostics.stage(0, checkpoint());
    assert.throws(() => f.diagnostics.stage(1, checkpoint({ component: 'finalizer', phase: 'cycle_terminal', requestsReserved: 0 }), () => { f.diagnostics.stage(1, checkpoint()); return true; }), code('blocked'));
    assert.equal(f.diagnostics.inspect().current!.sequence, 1);
  } finally { f.db.close(); }
});

test('standalone commits serialize through sync and latch failed durability', async () => {
  let release!: () => void, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async () => { calls++; await gate; throw Error(secret); }); try {
    const first = f.diagnostics.commit(0, checkpoint());
    const queued = f.diagnostics.commit(1, checkpoint({ phase: 'acknowledged', requestsReserved: 0 }));
    await Promise.resolve();
    assert.equal(calls, 1); assert.throws(() => f.diagnostics.stage(1, checkpoint()), code('blocked'));
    release();
    await assert.rejects(first, code('uncertain')); await assert.rejects(queued, code('uncertain'));
    assert.equal(calls, 1); assert.equal(f.diagnostics.inspect().current!.sequence, 1);
    assert.throws(() => f.diagnostics.stage(1, checkpoint()), code('uncertain'));
  } finally { f.db.close(); }
});

test('transport diagnostic is network-free, live, copied and preserves first failure through uncertainty', async () => {
  let calls = 0;
  const transport = new SyntheticJsonTransport({ syntheticOnly: true, origin: 'https://notion.invalid', requestBudget: 2, fetch: async () => { calls++; return new Response(secret, { status: 503 }); } });
  for (let i = 0; i < 5; i++) assert.equal(transport.diagnostic().requestsUsed, 0);
  assert.equal(calls, 0);
  await assert.rejects(transport.request({ url: 'https://notion.invalid/' + secret, method: 'POST', json: { secret } }), (e: unknown) => e instanceof SyntheticTransportError && e.code === 'response');
  assert.throws(() => transport.assertOperationComplete(), (e: unknown) => e instanceof SyntheticTransportError && e.code === 'uncertain');
  const snapshot = transport.diagnostic(true);
  assert.deepEqual(snapshot, { requestsUsed: 1, requestsCompleted: 1, requestsActive: 0, unresolved: true, firstFailure: { code: 'response', operationKind: 'write', httpStatusClass: 5, httpStatus: 503 } });
  assert.ok(!JSON.stringify(snapshot).includes(secret)); snapshot.firstFailure!.code = 'invalid';
  assert.equal(transport.diagnostic().firstFailure!.code, 'response'); assert.equal(calls, 1);
  assert.deepEqual(transport.state(), { used: 1, active: 0, uncertain: true, lastOperationKind: 'write' });
});

test('transport diagnostic never invokes hostile error accessors', async () => {
  let reads = 0; const error = new SyntheticTransportError('response');
  Object.defineProperty(error, 'code', { get() { reads++; throw Error(secret); } });
  const transport = new SyntheticJsonTransport({ syntheticOnly: true, origin: 'https://canvas.invalid', requestBudget: 1, fetch: async () => { throw error; } });
  await assert.rejects(transport.request({ url: 'https://canvas.invalid/' }));
  assert.equal(reads, 0); assert.equal(transport.diagnostic().firstFailure!.code, 'transport');
});

test('transport timeout retains active request and distinguishes completed from dispatched', async () => {
  let resolve!: (response: Response) => void;
  const transport = new SyntheticJsonTransport({ syntheticOnly: true, origin: 'https://canvas.invalid', requestBudget: 1, timeoutMs: 5, fetch: () => new Promise<Response>(r => { resolve = r; }) });
  await assert.rejects(transport.request({ url: 'https://canvas.invalid/' }), (e: unknown) => e instanceof SyntheticTransportError && e.code === 'timeout');
  assert.equal(transport.diagnostic().requestsUsed, 1); assert.equal(transport.diagnostic().requestsCompleted, 0); assert.equal(transport.diagnostic().requestsActive, 1);
  resolve(Response.json({})); await transport.settleStartedRequests();
  assert.equal(transport.diagnostic().requestsCompleted, 1); assert.equal(transport.diagnostic().requestsActive, 0); assert.equal(transport.diagnostic().firstFailure!.code, 'timeout');
});

test('diagnostics bundle for Worker browser without Node ports', async () => {
  const result = await build({ entryPoints: ['src/cloudflare/diagnostics.ts'], bundle: true, write: false, platform: 'browser', format: 'esm', metafile: true });
  assert.ok(result.outputFiles.length > 0);
  assert.ok(!Object.keys(result.metafile!.inputs).some(path => /better-sqlite3|node:/.test(path)));
});


test('diagnostic validation sanitizes proxy trap errors and enforces monotonic correlation', async () => {
  assert.throws(() => sanitizedDiagnosticCheckpoint(new Proxy({}, { getPrototypeOf() { throw Error(secret); } })), code('invalid'));
  const f = fixture(); try {
    await f.diagnostics.commit(0, checkpoint({ component: 'assignment', operationIndex: 2, operationsPlanned: 4, generation: 2, sourceRevision: 3, projected: 2, elapsedMs: 5 }));
    const base = checkpoint({ component: 'assignment', operationIndex: 2, operationsPlanned: 4, generation: 2, sourceRevision: 3, projected: 2, elapsedMs: 5, phase: 'acknowledged', requestsReserved: 0 });
    for (const change of [{ component: 'source' }, { operationIndex: 1 }, { generation: 1 }, { sourceRevision: 2 }, { projected: 1 }, { elapsedMs: 4 }]) {
      await assert.rejects(f.diagnostics.commit(1, { ...base, ...change }), code('stale'));
    }
    await f.diagnostics.commit(1, base);
    await assert.rejects(f.diagnostics.commit(2, { ...base, phase: 'admitted', requestsReserved: 1 }), code('stale'));
    assert.equal(f.diagnostics.inspect().current!.sequence, 2);
  } finally { f.db.close(); }
});

test('successful sync serializes queued stages and reconstructed read preserves evidence', async () => {
  let release!: () => void, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async () => { if (++calls === 1) await gate; }); try {
    const first = f.diagnostics.commit(0, checkpoint());
    const second = f.diagnostics.commit(1, checkpoint({ phase: 'acknowledged', requestsKnown: 2, requestsReserved: 0 }));
    await Promise.resolve(); assert.equal(calls, 1); assert.equal(f.diagnostics.inspect().current!.sequence, 1);
    release(); await first; await second;
    assert.equal(calls, 2);
    const restored = new SyntheticRunnerDiagnostics(f.storage, { syntheticOnly: true });
    assert.deepEqual(restored.inspect(), f.diagnostics.inspect());
    const row = f.db.prepare('SELECT document FROM synthetic_runner_diagnostics_v1').get() as { document: string };
    f.db.prepare('UPDATE synthetic_runner_diagnostics_v1 SET document=?').run(' '.repeat(2049));
    assert.throws(() => restored.inspect(), code('invalid'));
    f.db.prepare('UPDATE synthetic_runner_diagnostics_v1 SET document=?').run(row.document);
    assert.equal(restored.inspect().current!.sequence, 2);
  } finally { f.db.close(); }
});
