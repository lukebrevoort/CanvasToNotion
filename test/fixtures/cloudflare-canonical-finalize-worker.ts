/** Entire canonical dummy pipeline in actual workerd, no provider/network access. */
import { createStore, type AssignmentInput } from '../../src/store/core.js';
import { createDurableSqlDatabase } from '../../src/cloudflare/canonical-sql.js';
import { SyntheticCanonicalCycle } from '../../src/cloudflare/canonical-cycle.js';
import { SyntheticCanonicalCourseProjector, planCanonicalCourseProjection } from '../../src/cloudflare/canonical-course-project.js';
import { SyntheticCanonicalCoverage } from '../../src/cloudflare/canonical-coverage.js';
import { SyntheticCanonicalFinalizer } from '../../src/cloudflare/canonical-finalize.js';
import { SyntheticCanonicalProjector } from '../../src/cloudflare/canonical-project.js';
import { planCanonicalPendingBatch } from '../../src/cloudflare/canonical-plan.js';
import { CompactSyntheticJournal, compactTriggerId } from '../../src/cloudflare/compact-journal.js';
import { CompactSyntheticCoordinator, type CompactReady } from '../../src/cloudflare/compact-coordinator.js';
import { DurableSqlCompactStorage } from '../../src/cloudflare/compact-sqlite-storage.js';
import { SyntheticAuthStateAdapter, createSyntheticAesGcmCipher, type SyntheticAuthStateRecord } from '../../src/cloudflare/auth-state.js';
import { SyntheticJsonTransport } from '../../src/cloudflare/transport.js';
import type { DurableSqlStorage } from '../../src/cloudflare/sqlite-storage.js';
import { SyntheticSqlPort } from './synthetic-sql-port.js';
import { initialProvider, providerFetch } from './canonical-projection-http.js';
const COURSE = 990000001, IDS = [990000020, 990000021];
const binding = { accountId: 'SYNTHETIC_account', sourceId: 'SYNTHETIC_canvas', destinationId: 'SYNTHETIC_notion' };
const destinations = { assignmentsDbId: 'SYNTHETIC_assignments_db', assignmentsDsId: 'SYNTHETIC_assignments_ds', coursesDbId: 'SYNTHETIC_courses_db', coursesDsId: 'SYNTHETIC_courses_ds' };
const deps = { now: () => '2026-11-04T02:00:00.000Z', randomUUID: () => crypto.randomUUID() };
const assignment = (id: number): AssignmentInput => ({ canvas_id: id, course_id: COURSE, name: 'dummy-assignment', due_at: null, calendar_due_at: null, unlock_at: null, lock_at: null, points_possible: 10, description_html: '<p>Dummy</p>', submission_types: '["online_text_entry"]', group_id: null, group_name: null, group_weight: null, is_quiz: false, position: 1, updated_at: null, sub_workflow_state: 'graded', sub_score: 8, sub_grade: '8', sub_submitted_at: null, sub_graded_at: null, sub_attempts: 1, sub_late: false, sub_excused: null, sub_missing: false });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export class SyntheticCanonicalFinalizeObject {
  private storage: DurableSqlStorage; private db; private store; private journal; private gate; private authPromise?: Promise<SyntheticAuthStateAdapter>; private fault = ''; private diagnostic = '';
  constructor(private state: { storage: DurableSqlStorage }) {
    this.storage = { sql: state.storage.sql, sync: async () => { await state.storage.sync(); if (this.fault === 'sync-loss' && this.successful()) throw Error('Dummy success durability acknowledgment loss'); }, transactionSync: callback => state.storage.transactionSync(() => { const value = callback(); if (this.fault === 'rollback' && this.successful()) throw Error('Dummy finalization rollback'); return value; }) };
    this.db = createDurableSqlDatabase(this.storage); this.store = createStore(this.db, deps); this.journal = new CompactSyntheticJournal(new DurableSqlCompactStorage(this.storage));
    this.gate = new CompactSyntheticCoordinator(this.storage, binding, ready => this.verifyReady(ready));
  }
  private successful() { return (this.state.storage.sql.exec('SELECT status FROM sync_runs ORDER BY id DESC LIMIT 1').toArray()[0] as any)?.status === 'ok'; }
  private auth() { return this.authPromise ??= (async () => { const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(23), 'AES-GCM', false, ['encrypt', 'decrypt']); return new SyntheticAuthStateAdapter({ scope: { ...binding, syntheticOnly: true }, storage: new SyntheticSqlPort<SyntheticAuthStateRecord>(this.storage), cipher: createSyntheticAesGcmCipher(key) }); })(); }
  private read(name: string): any { const row = this.db.prepare(`SELECT document FROM ${name} WHERE slot=1`).get() as { document: string } | undefined; return row ? JSON.parse(row.document) : null; }
  private async put(name: string, value: unknown) { this.db.exec(`CREATE TABLE IF NOT EXISTS ${name}(slot INTEGER PRIMARY KEY,document TEXT NOT NULL)`); this.db.prepare(`INSERT INTO ${name} VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document`).run(JSON.stringify(value)); await this.storage.sync(); }
  private async verifyReady(ready: CompactReady) { const j = await this.journal.inspect(); return j.active === null && j.generation === ready.reference.journalGeneration && j.rootDigest === ready.reference.journalRootDigest && same(j.latestTerminal, ready.terminal); }
  private sourceRef() { const s = this.read('synthetic_canonical_cycle_v1'); return { cycleId: s.cycleId, revision: s.revision, runId: s.runId }; }
  private async initialize(mode: string) {
    const cycle = new SyntheticCanonicalCycle(this.storage, deps); let source = await cycle.initialize({ syntheticOnly: true, cycleId: 'SYNTHETIC_cycle', full: false });
    while (source.phase !== 'source_complete') source = await cycle.step({ cycleId: source.cycleId, revision: source.revision }, new SyntheticJsonTransport({ syntheticOnly: true, origin: 'https://canvas.invalid', requestBudget: 1, fetch: async input => { const path = new URL(String(input)).pathname; return Response.json(path.endsWith('/users/self') ? { id: 990000005 } : path.endsWith('/courses') ? [{ id: COURSE, name: 'dummy-course', course_code: 'dummy-code', time_zone: 'UTC' }] : []); } }));
    for (const id of IDS) { this.store.upsertAssignment({ ...assignment(id), sub_score: 7, sub_grade: '7' }); this.store.completeProjection(this.store.pendingProjectionsForCourse(COURSE).find(p => p.assignment_id === id)!); this.store.upsertAssignment(assignment(id)); }
    const provider = initialProvider([COURSE, ...IDS]); if (mode === 'deferred') provider.pages[`SYNTHETIC_page_${IDS[0]}`].properties['Do Not Sync'].checkbox = true;
    await this.put('dummy_final_provider', provider); await this.journal.initialize(binding); await (await this.auth()).initialize({ accessToken: 'dummy-access', refreshToken: 'dummy-refresh', expiresAt: Date.now() + 600000 });
    await this.gate.initialize();
    let ready = await this.gate.importArtifact({ artifactId: 'SYNTHETIC_cycle_fixture', artifactDigest: '1'.repeat(64), cursorId: 'SYNTHETIC_cursor_0', journalGeneration: 0, journalRootDigest: '0'.repeat(64) }, async () => ({ receiptId: 'SYNTHETIC_initial_ready' }));
    const owner = new SyntheticCanonicalCourseProjector(this.storage);
    const plan = await planCanonicalCourseProjection(this.storage, { mode: 'dummy', cycle: this.sourceRef(), binding, destinations, courseId: COURSE, courseLabel: 'dummy-code', domain: 'dummy.invalid' });
    ready = await this.gate.run({ triggerId: compactTriggerId(0), expected: ready.reference, nextCursorId: 'SYNTHETIC_cursor_1', plan: [{ kind: plan.kind, targetId: plan.targetId, requestDigest: plan.requestDigest }] }, async admission => {
      const result = await owner.run({ plan, handle: await this.journal.admit(admission), journal: this.journal, auth: await this.auth(), authGeneration: 0, nowMs: () => Date.now(), minValidityMs: 15000, operationTimeoutMs: 10000, timeoutMs: 1000, requestBudget: 50, maxResponseBytes: 65536, fetch: providerFetch(provider, () => this.put('dummy_final_provider', provider), 'success'), verifyResult: async (plan, id) => provider.pages[id]?.properties.CourseID.number === plan.courseId });
      return { terminal: result.terminal!, receiptId: result.mappings[0]!.receiptId };
    });
    const artifact = await owner.sealMappings(this.journal, 'SYNTHETIC_final_course_artifact');
    const mappings = await owner.rehydrateMappings(artifact);
    const context = { binding, destinations, observedCourses: mappings.map(m => ({ courseId: m.plan.courseId, coursePageId: m.coursePageId, courseLabel: m.plan.courseLabel, domain: m.plan.domain })) };
    const verifyContext = (_cycle: any, c: any, ref?: any) => { owner.assertMappingArtifact(mappings, ref ?? artifact); return _cycle.cycleId === this.sourceRef().cycleId && _cycle.revision === this.sourceRef().revision && _cycle.runId === this.sourceRef().runId && c.observedCourses.length === 1 && c.observedCourses[0].courseId === COURSE && c.observedCourses[0].coursePageId === mappings[0]!.coursePageId && c.observedCourses[0].courseLabel === mappings[0]!.plan.courseLabel && c.observedCourses[0].domain === 'dummy.invalid' && Object.entries(binding).every(([key, value]) => c.binding[key] === value) && Object.entries(destinations).every(([key, value]) => c.destinations[key] === value); };
    const coverage = new SyntheticCanonicalCoverage(this.storage, deps);
    const coverageRef = await coverage.capture({ cycle: this.sourceRef(), planRequest: { mode: 'dummy', ...context, maxOperations: 2 }, courseArtifactReference: artifact, verifyContext });
    await this.put('dummy_final_meta', { artifact, coverageRef, context, mode });
    return { ready, coverageRef, artifact };
  }
  private async project(body: any) {
    this.fault = body.fault ?? '';
    const meta = this.read('dummy_final_meta');
    const owner = new SyntheticCanonicalCourseProjector(this.storage); const mappings = await owner.rehydrateMappings(meta.artifact);
    const verifyContext = (_cycle: any, c: any, ref?: any) => { owner.assertMappingArtifact(mappings, ref ?? meta.artifact); return _cycle.cycleId === this.sourceRef().cycleId && _cycle.revision === this.sourceRef().revision && _cycle.runId === this.sourceRef().runId && c.observedCourses.length === 1 && c.observedCourses[0].courseId === COURSE && c.observedCourses[0].coursePageId === mappings[0]!.coursePageId && c.observedCourses[0].courseLabel === mappings[0]!.plan.courseLabel && c.observedCourses[0].domain === 'dummy.invalid' && Object.entries(binding).every(([key, value]) => c.binding[key] === value) && Object.entries(destinations).every(([key, value]) => c.destinations[key] === value); };
    const coverage = new SyntheticCanonicalCoverage(this.storage, deps); await coverage.inspect(meta.coverageRef);
    const projector = new SyntheticCanonicalProjector(this.storage, deps); const old = await projector.inspect();
    const plan = await planCanonicalPendingBatch(this.store, { mode: 'dummy', ...meta.context, maxOperations: body.limit ?? 2, ...(old ? { attemptedAssignmentIds: old.attemptedAssignmentIds } : {}) });
    const ready = (await this.gate.inspect()).ready!; const nextCursorId = `SYNTHETIC_cursor_${ready.reference.journalGeneration + 1}`;
    const foreign = { sql: this.storage.sql, sync: () => this.storage.sync(), transactionSync: <T>(f: () => T) => this.storage.transactionSync(f) };
    const finalizer = new SyntheticCanonicalFinalizer(body.fault === 'cross-storage' ? foreign : this.storage, deps);
    let proof: Awaited<ReturnType<SyntheticCanonicalFinalizer['prepare']>>;
    const hook = body.finalize ? body.fault === 'async' ? async () => {} : (context: any) => { try { finalizer.commit(body.fault === 'forged' ? structuredClone(proof) : proof, context); } catch (e) { this.diagnostic = `commit: ${String(e)}`; throw e; } if (body.fault === 'thenable') return Promise.resolve(); } : undefined;
    const provider = this.read('dummy_final_provider');
    return await this.gate.run({ triggerId: compactTriggerId(ready.reference.journalGeneration), expected: ready.reference, nextCursorId, plan: plan.operations.map(({ kind, targetId, requestDigest }) => ({ kind, targetId, requestDigest })) }, async admission => {
      const result = await projector.run({ plan, handle: await this.journal.admit(admission), cycle: this.sourceRef(), journal: this.journal, auth: await this.auth(), authGeneration: 0, ...(old?.terminal ? { previousTerminal: old.terminal } : {}), coverage: { ledger: coverage, reference: meta.coverageRef, verifyContext }, nowMs: () => Date.now(), minValidityMs: 15000, operationTimeoutMs: 10000, requestBudget: 50, timeoutMs: 1000, maxResponseBytes: 65536, fetch: providerFetch(provider, () => this.put('dummy_final_provider', provider), 'success'), verifyContext,
        verifyResult: async (operation, result) => { const page = provider.pages[result.pageId]; if (!page || !page.properties.Hidden.checkbox || !page.properties['In Progress'].checkbox) return false; if (!result.pushed) return page.properties['Do Not Sync'].checkbox === true; return page.properties.AssignmentID.number === operation.assignmentId && page.blocks.some((b: any) => JSON.stringify(b).includes(`revision=${operation.revision}`)); },
      }).catch(e => { this.diagnostic = `project: ${String(e)}`; throw e; });
      if (body.finalize) {
        const predicted: CompactReady = { reference: { ...ready.reference, cursorId: nextCursorId, journalGeneration: ready.reference.journalGeneration + 1, journalRootDigest: result.terminal.rootDigest }, terminal: result.terminal, receiptId: result.receiptId };
        try { proof = await finalizer.prepare({ ready: predicted, coverageReference: body.fault === 'wrong-reference' ? { ...meta.coverageRef, checksum: '0'.repeat(64) } : meta.coverageRef, courseArtifactReference: meta.artifact }); } catch (e) { this.diagnostic = `prepare: ${String(e)}`; throw e; }
        if (body.fault === 'outside-hook') finalizer.commit(proof, { storage: this.storage, ready: predicted });
        if (body.fault === 'stale') { this.db.prepare('UPDATE assignments SET name=? WHERE canvas_id=?').run('dummy-late-change', IDS[0]!); await this.storage.sync(); }
      }
      return { terminal: result.terminal, receiptId: result.receiptId };
    }, hook);
  }
  async fetch(request: Request) {
    const body = await request.json() as any;
    try {
      if (body.action === 'initialize') return Response.json(await this.initialize(body.mode ?? 'normal'));
      if (body.action === 'inspect') return Response.json({ gate: await this.gate.inspect(), journal: await this.journal.inspect(), source: this.read('synthetic_canonical_cycle_v1'), validatedSource: await new SyntheticCanonicalCycle(this.storage, deps).inspect(), runs: this.db.prepare('SELECT * FROM sync_runs').all(), pending: this.store.pendingProjectionsForCourse(COURSE), watermark: this.store.lastSuccessfulSyncStart()?.toISOString() ?? null, provider: this.read('dummy_final_provider'), meta: this.read('dummy_final_meta') });
      if (body.action === 'unrelated-generation') {
        const ready = (await this.gate.inspect()).ready!;
        return Response.json(await this.gate.run({ triggerId: compactTriggerId(ready.reference.journalGeneration), expected: ready.reference, nextCursorId: `SYNTHETIC_unrelated_${ready.reference.journalGeneration}`, plan: [] }, async admission => ({ terminal: await this.journal.finish(await this.journal.admit(admission)), receiptId: 'SYNTHETIC_unrelated_empty' })));
      }
      if (body.action === 'project') return Response.json(await this.project(body));
      if (body.action === 'source-step' || body.action === 'source-retry') {
        const cycle = new SyntheticCanonicalCycle(this.storage, deps); const source = await cycle.inspect(); if (!source) throw Error('Missing source cycle');
        const transport = new SyntheticJsonTransport({ syntheticOnly: true, origin: 'https://canvas.invalid', requestBudget: 1, fetch: async () => { throw Error('Finalized source dispatched'); } });
        return Response.json(body.action === 'source-step' ? await cycle.step({ cycleId: source.cycleId, revision: source.revision }, transport) : await cycle.retryRead({ cycleId: source.cycleId, revision: source.revision }, transport));
      }
      throw Error('Unknown dummy action');
    } catch (error) { return Response.json({ error: error instanceof Error ? error.message : String(error), diagnostic: this.diagnostic }, { status: 409 }); }
  }
}
export default { fetch(request: Request, env: { FINAL: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }) { return env.FINAL.get(env.FINAL.idFromName(new URL(request.url).pathname)).fetch(request); } };
