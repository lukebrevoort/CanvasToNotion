/** Dummy next-cycle harness reuses the immutable full canonical finalization pipeline. */
import { SyntheticCanonicalFinalizeObject } from './cloudflare-canonical-finalize-worker.js';
import { createSyntheticAesGcmCipher } from '../../src/cloudflare/auth-state.js';
import { SyntheticCanonicalCycle } from '../../src/cloudflare/canonical-cycle.js';
import { SyntheticCanonicalNextCycle } from '../../src/cloudflare/canonical-next-cycle.js';
import { compactTriggerId } from '../../src/cloudflare/compact-journal.js';
import type { DurableSqlStorage } from '../../src/cloudflare/sqlite-storage.js';

import { createStore, type AssignmentInput } from '../../src/store/core.js';
import { SyntheticCanonicalCourseProjector, planCanonicalCourseProjection } from '../../src/cloudflare/canonical-course-project.js';
import { SyntheticCanonicalCoverage } from '../../src/cloudflare/canonical-coverage.js';
import { SyntheticCanonicalFinalizer } from '../../src/cloudflare/canonical-finalize.js';
import { SyntheticCanonicalProjector } from '../../src/cloudflare/canonical-project.js';
import { planCanonicalPendingBatch } from '../../src/cloudflare/canonical-plan.js';
import type { CompactReady } from '../../src/cloudflare/compact-coordinator.js';
import { SyntheticJsonTransport } from '../../src/cloudflare/transport.js';
import { providerFetch } from './canonical-projection-http.js';
const nextDeps = { now: () => '2026-11-04T03:00:00.000Z', randomUUID: () => crypto.randomUUID() };
const COURSE = 990000001, IDS = [990000020, 990000021];
const binding = { accountId: 'SYNTHETIC_account', sourceId: 'SYNTHETIC_canvas', destinationId: 'SYNTHETIC_notion' };
const destinations = { assignmentsDbId: 'SYNTHETIC_assignments_db', assignmentsDsId: 'SYNTHETIC_assignments_ds', coursesDbId: 'SYNTHETIC_courses_db', coursesDsId: 'SYNTHETIC_courses_ds' };

const assignment = (id: number): AssignmentInput => ({ canvas_id: id, course_id: COURSE, name: 'dummy-assignment', due_at: null, calendar_due_at: null, unlock_at: null, lock_at: null, points_possible: 10, description_html: '<p>Dummy</p>', submission_types: '["online_text_entry"]', group_id: null, group_name: null, group_weight: null, is_quiz: false, position: 1, updated_at: null, sub_workflow_state: 'graded', sub_score: 8, sub_grade: '8', sub_submitted_at: null, sub_graded_at: null, sub_attempts: 1, sub_late: false, sub_excused: null, sub_missing: false });

export class SyntheticCanonicalNextCycleObject extends SyntheticCanonicalFinalizeObject {
  private nextFault = { value: '' };
  constructor(state: { storage: DurableSqlStorage }) {
    const fault = { value: '' };
    const hasSuccessor = () => Number(state.storage.sql.exec('SELECT COUNT(*) AS count FROM sync_runs WHERE started_at=?', nextDeps.now()).toArray()[0]?.count ?? 0) > 0;
    const storage: DurableSqlStorage = {
      sql: state.storage.sql,
      sync: async () => { await state.storage.sync(); if (fault.value === 'sync-loss' && hasSuccessor()) throw Error('Dummy next-cycle durability acknowledgment loss'); },
      transactionSync: callback => state.storage.transactionSync(() => { const result = callback(); if (fault.value === 'rollback' && hasSuccessor()) throw Error('Dummy next-cycle transaction rollback'); return result; }),
    };
    super({ storage }); this.nextFault = fault;
  }
  private base(): any { return this; }
  private dump() {
    const base = this.base();
    const tables = base.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf%' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
    return Object.fromEntries(tables.map(({ name }) => [name, base.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
  }
  private mutateDocument(table: string, change: (v: any) => void) {
    const base = this.base(), value = base.read(table); change(value);
    base.db.prepare(`UPDATE ${table} SET document=? WHERE slot=1`).run(JSON.stringify(value));
  }
  private seedPreserved() {
    const base = this.base();
    base.db.prepare("INSERT INTO meta(key,value) VALUES('dummy-next-preserved','unchanged')").run();
    base.db.prepare("INSERT INTO sync_runs(id,started_at,finished_at,status,error) VALUES(-10,'2026-01-01T00:00:00.000Z','2026-01-01T00:01:00.000Z','error','Dummy historical failure')").run();
    for (const table of ['dummy_legacy_journal_v1', 'dummy_legacy_coordinator_v1', 'dummy_unrelated_legacy']) {
      base.db.exec(`CREATE TABLE ${table}(slot INTEGER PRIMARY KEY,document TEXT NOT NULL)`);
      base.db.prepare(`INSERT INTO ${table} VALUES(1,?)`).run(JSON.stringify({ dummy: true, preserved: table }));
    }
  }
  private async next(body: any) {
    const base = this.base(), fault = body.fault ?? '';
    this.nextFault.value = fault;
    if (fault === 'unmatched-running') base.db.prepare("INSERT INTO sync_runs(started_at,status) VALUES('2026-11-04T02:30:00.000Z','running')").run();
    if (fault === 'uncertain') this.mutateDocument('synthetic_compact_coordinator_v2', value => { value.phase = 'uncertain'; });
    if (fault === 'active') { const journal = await base.journal.inspect(); await base.journal.admit({ ...journal.binding, expectedGeneration: journal.generation, triggerId: compactTriggerId(journal.generation), plan: [] }); }
    if (fault === 'working-unresolved') this.mutateDocument('synthetic_canonical_projection_v1', value => { value.phase = 'running'; });
    if (fault === 'auth-uncertain') this.mutateDocument('synthetic_auth_state', value => { value.status = 'uncertain'; });
    const storage = fault === 'cross-storage' ? { sql: base.storage.sql, sync: () => base.storage.sync(), transactionSync: <T>(callback: () => T) => base.storage.transactionSync(callback) } : base.storage;
    const next = new SyntheticCanonicalNextCycle(storage, nextDeps);
    const ready = (await base.gate.inspect()).ready;
    const proof = await next.prepare({ syntheticOnly: true, cycleId: body.cycleId ?? 'SYNTHETIC_next', expectedGeneration: body.expectedGeneration ?? ready.reference.journalGeneration, authGeneration: body.authGeneration ?? 0, full: body.full ?? false });
    if (fault === 'stale') base.db.prepare("UPDATE meta SET value='dummy-after-prepare' WHERE key='dummy-next-preserved'").run();
    if (fault === 'changed-auth') this.mutateDocument('synthetic_auth_state', value => { value.generation++; });
    if (fault === 'changed-auth-envelope') this.mutateDocument('synthetic_auth_state', value => { value.envelope.iv = 'AAAAAAAAAAAAAAAA'; });
    if (fault === 'changed-assignment') base.db.prepare('UPDATE assignments SET name=?').run('dummy-after-prepare');
    if (fault === 'outside-hook') next.commit(proof, { storage: base.storage, ready });
    return base.gate.run(proof.admission, async (request: any) => {
      const handle = await base.journal.admit(request);
      return { terminal: await base.journal.finish(handle), receiptId: proof.receiptId };
    }, (context: any) => {
      next.commit(fault === 'forged' ? structuredClone(proof) : proof, context);
      if (fault === 'thenable') return Promise.resolve();
    });
  }
  private async continuePipeline(mode: string) {
    const base = this.base();
    const cycle = new SyntheticCanonicalCycle(base.storage, nextDeps); let source = (await cycle.inspect())!;
    while (source.phase !== 'source_complete') source = await cycle.step({ cycleId: source.cycleId, revision: source.revision }, new SyntheticJsonTransport({ syntheticOnly: true, origin: 'https://canvas.invalid', requestBudget: 1, fetch: async input => { const path = new URL(String(input)).pathname; return Response.json(path.endsWith('/users/self') ? { id: 990000005 } : path.endsWith('/courses') ? [{ id: COURSE, name: 'dummy-course', course_code: 'dummy-code', time_zone: 'UTC' }] : []); } }));
    const store = createStore(base.db, nextDeps);
    for (const id of IDS) store.upsertAssignment({ ...assignment(id), sub_score: 9, sub_grade: '9' });
    const provider = base.read('dummy_final_provider');
    for (const id of IDS) provider.pages[`SYNTHETIC_page_${id}`].properties['Do Not Sync'].checkbox = false;
    await base.put('dummy_final_provider', provider);
    let ready = (await base.gate.inspect()).ready!;
    const owner = new SyntheticCanonicalCourseProjector(base.storage);
    const plan = await planCanonicalCourseProjection(base.storage, { mode: 'dummy', cycle: base.sourceRef(), binding, destinations, courseId: COURSE, courseLabel: 'dummy-code', domain: 'dummy.invalid' });
    ready = await base.gate.run({ triggerId: compactTriggerId(ready.reference.journalGeneration), expected: ready.reference, nextCursorId: `SYNTHETIC_course_${ready.reference.journalGeneration}`, plan: [{ kind: plan.kind, targetId: plan.targetId, requestDigest: plan.requestDigest }] }, async (admission: any) => {
      const result = await owner.run({ plan, handle: await base.journal.admit(admission), journal: base.journal, auth: await base.auth(), authGeneration: 0, nowMs: () => Date.now(), minValidityMs: 15000, operationTimeoutMs: 10000, timeoutMs: 1000, requestBudget: 50, maxResponseBytes: 65536, fetch: providerFetch(provider, () => base.put('dummy_final_provider', provider), 'success'), verifyResult: async (plan, id) => provider.pages[id]?.properties.CourseID.number === plan.courseId });
      return { terminal: result.terminal!, receiptId: result.mappings[0]!.receiptId };
    });
    const artifact = await owner.sealMappings(base.journal, 'SYNTHETIC_second_course_artifact');
    const mappings = await owner.rehydrateMappings(artifact);
    const context = { binding, destinations, observedCourses: mappings.map(m => ({ courseId: m.plan.courseId, coursePageId: m.coursePageId, courseLabel: m.plan.courseLabel, domain: m.plan.domain })) };
    const verifyContext = (_cycle: any, c: any, ref?: any) => { owner.assertMappingArtifact(mappings, ref ?? artifact); return _cycle.cycleId === base.sourceRef().cycleId && _cycle.revision === base.sourceRef().revision && _cycle.runId === base.sourceRef().runId && c.observedCourses.length === 1 && c.observedCourses[0].courseId === COURSE && c.observedCourses[0].coursePageId === mappings[0]!.coursePageId && c.observedCourses[0].courseLabel === mappings[0]!.plan.courseLabel && c.observedCourses[0].domain === 'dummy.invalid' && Object.entries(binding).every(([key, value]) => c.binding[key] === value) && Object.entries(destinations).every(([key, value]) => c.destinations[key] === value); };
    const coverage = new SyntheticCanonicalCoverage(base.storage, nextDeps);
    const coverageRef = await coverage.capture({ cycle: base.sourceRef(), planRequest: { mode: 'dummy', ...context, maxOperations: 2 }, courseArtifactReference: artifact, verifyContext });
    await base.put('dummy_final_meta', { artifact, coverageRef, context, mode });
    return { ready, coverageRef, artifact };
  }
  private async secondProject(body: any) {
    const base = this.base();
    base.fault = body.fault ?? '';
    const meta = base.read('dummy_final_meta');
    const owner = new SyntheticCanonicalCourseProjector(base.storage); const mappings = await owner.rehydrateMappings(meta.artifact);
    const verifyContext = (_cycle: any, c: any, ref?: any) => { owner.assertMappingArtifact(mappings, ref ?? meta.artifact); return _cycle.cycleId === base.sourceRef().cycleId && _cycle.revision === base.sourceRef().revision && _cycle.runId === base.sourceRef().runId && c.observedCourses.length === 1 && c.observedCourses[0].courseId === COURSE && c.observedCourses[0].coursePageId === mappings[0]!.coursePageId && c.observedCourses[0].courseLabel === mappings[0]!.plan.courseLabel && c.observedCourses[0].domain === 'dummy.invalid' && Object.entries(binding).every(([key, value]) => c.binding[key] === value) && Object.entries(destinations).every(([key, value]) => c.destinations[key] === value); };
    const coverage = new SyntheticCanonicalCoverage(base.storage, nextDeps); await coverage.inspect(meta.coverageRef);
    const projector = new SyntheticCanonicalProjector(base.storage, nextDeps); const old = await projector.inspect();
    const plan = await planCanonicalPendingBatch(base.store, { mode: 'dummy', ...meta.context, maxOperations: body.limit ?? 2, ...(old ? { attemptedAssignmentIds: old.attemptedAssignmentIds } : {}) });
    const ready = (await base.gate.inspect()).ready!; const nextCursorId = `SYNTHETIC_cursor_${ready.reference.journalGeneration + 1}`;
    const foreign = { sql: base.storage.sql, sync: () => base.storage.sync(), transactionSync: <T>(f: () => T) => base.storage.transactionSync(f) };
    const finalizer = new SyntheticCanonicalFinalizer(body.fault === 'cross-storage' ? foreign : base.storage, nextDeps);
    let proof: Awaited<ReturnType<SyntheticCanonicalFinalizer['prepare']>>;
    const hook = body.finalize ? body.fault === 'async' ? async () => {} : (context: any) => { try { finalizer.commit(body.fault === 'forged' ? structuredClone(proof) : proof, context); } catch (e) { base.diagnostic = `commit: ${String(e)}`; throw e; } if (body.fault === 'thenable') return Promise.resolve(); } : undefined;
    const provider = base.read('dummy_final_provider');
    return await base.gate.run({ triggerId: compactTriggerId(ready.reference.journalGeneration), expected: ready.reference, nextCursorId, plan: plan.operations.map(({ kind, targetId, requestDigest }) => ({ kind, targetId, requestDigest })) }, async (admission: any) => {
      const result = await projector.run({ plan, handle: await base.journal.admit(admission), cycle: base.sourceRef(), journal: base.journal, auth: await base.auth(), authGeneration: 0, ...(old?.terminal ? { previousTerminal: old.terminal } : {}), coverage: { ledger: coverage, reference: meta.coverageRef, verifyContext }, nowMs: () => Date.now(), minValidityMs: 15000, operationTimeoutMs: 10000, requestBudget: 50, timeoutMs: 1000, maxResponseBytes: 65536, fetch: providerFetch(provider, () => base.put('dummy_final_provider', provider), 'success'), verifyContext,
        verifyResult: async (operation, result) => { const page = provider.pages[result.pageId]; if (!page || !page.properties.Hidden.checkbox || !page.properties['In Progress'].checkbox) return false; if (!result.pushed) return page.properties['Do Not Sync'].checkbox === true; return page.properties.AssignmentID.number === operation.assignmentId && page.blocks.some((b: any) => JSON.stringify(b).includes(`revision=${operation.revision}`)); },
      }).catch(e => { base.diagnostic = `project: ${String(e)}`; throw e; });
      if (body.finalize) {
        const predicted: CompactReady = { reference: { ...ready.reference, cursorId: nextCursorId, journalGeneration: ready.reference.journalGeneration + 1, journalRootDigest: result.terminal.rootDigest }, terminal: result.terminal, receiptId: result.receiptId };
        try { proof = await finalizer.prepare({ ready: predicted, coverageReference: body.fault === 'wrong-reference' ? { ...meta.coverageRef, checksum: '0'.repeat(64) } : meta.coverageRef, courseArtifactReference: meta.artifact }); } catch (e) { base.diagnostic = `prepare: ${String(e)}`; throw e; }
        if (body.fault === 'outside-hook') finalizer.commit(proof, { storage: base.storage, ready: predicted });
        if (body.fault === 'stale') { base.db.prepare('UPDATE assignments SET name=? WHERE canvas_id=?').run('dummy-late-change', IDS[0]!); await base.storage.sync(); }
      }
      return { terminal: result.terminal, receiptId: result.receiptId };
    }, hook);
  }
  override async fetch(request: Request) {
    const body = await request.clone().json() as any;
    try {
      if (body.action === 'inspect-all') {
        const base = this.base(); let validatedSource: any, validatedSourceError: string | undefined;
        try { validatedSource = await new SyntheticCanonicalCycle(base.storage, nextDeps).inspect(); } catch (error) { validatedSourceError = String(error); }
        return Response.json({ state: { gate: await base.gate.inspect(), journal: await base.journal.inspect(), source: base.read('synthetic_canonical_cycle_v1'), validatedSource, validatedSourceError, runs: base.db.prepare('SELECT * FROM sync_runs').all(), pending: base.store.pendingProjectionsForCourse(990000001), watermark: base.store.lastSuccessfulSyncStart()?.toISOString() ?? null, provider: base.read('dummy_final_provider'), meta: base.read('dummy_final_meta') }, tables: this.dump() });
      }
      if (body.action === 'expire-auth') {
        const base = this.base(), record = base.read('synthetic_auth_state');
        const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(23), 'AES-GCM', false, ['encrypt', 'decrypt']);
        record.envelope = await createSyntheticAesGcmCipher(key).seal({ accessToken: 'dummy-access', refreshToken: 'dummy-refresh', expiresAt: 1 }, { schemaVersion: 1, binding: record.binding, generation: record.generation });
        await base.put('synthetic_auth_state', record); return Response.json({ expiredDummyToken: true });
      }
      if (body.action === 'seed-preserved') { this.seedPreserved(); await this.base().storage.sync(); return Response.json({ seeded: true }); }
      if (body.action === 'continue-pipeline') return Response.json(await this.continuePipeline('second'));
      if (body.action === 'second-project') return Response.json(await this.secondProject({ finalize: true }));
      if (body.action === 'next') return Response.json(await this.next(body));
      return super.fetch(request);
    } catch (error) { return Response.json({ error: String(error) }, { status: 409 }); }
  }
}
export default { fetch(request: Request, env: { NEXT: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }) { return env.NEXT.get(env.NEXT.idFromName(new URL(request.url).pathname)).fetch(request); } };
