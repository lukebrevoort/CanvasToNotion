/** Dummy-only atomic publication of canonical cycle success. Evidence comes from
 * same-storage source, sealed courses, immutable coverage, projection and journal
 * records. Outcomes rely on trusted internal insertion provenance, not signatures
 * or fresh provider readback. No recurrence, recovery, HTTP or scheduler exists.
 */
import type { StoreDependencies } from '../store/core.js';
import { createDurableSqlDatabase } from './canonical-sql.js';
import type { DurableSqlStorage } from './sqlite-storage.js';
import { SyntheticCanonicalCycle, validateCanonicalCycleState, type CanonicalCycleState } from './canonical-cycle.js';
import { SyntheticCanonicalCoverage, type CanonicalCoverageReference, type CanonicalCoverageOutcome } from './canonical-coverage.js';
import { SyntheticCanonicalCourseProjector, type CanonicalCourseArtifactReference } from './canonical-course-project.js';
import { compactPlanDigest, compactTriggerId, type CompactTerminal, type CompactState } from './compact-journal.js';
import { assertCompactReadyCommitContext, type CompactReady, type CompactReadyCommitHook, type CompactCoordinatorState } from './compact-coordinator.js';
import type { CanonicalProjectionState } from './canonical-project.js';
import type { CanonicalPendingPlan } from './canonical-plan.js';

export class CanonicalFinalizationError extends Error {
  constructor(readonly code: 'source' | 'coverage' | 'course' | 'projection' | 'journal' | 'coordinator' | 'stale' | 'unissued' | 'storage' | 'invalid') {
    super(`Synthetic canonical finalization: ${code}`); this.name = 'CanonicalFinalizationError';
  }
}
function fail(code: CanonicalFinalizationError['code']): never { throw new CanonicalFinalizationError(code); }
function stable(v: any): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
}
const same = (a: unknown, b: unknown) => stable(a) === stable(b);
// Exactly the encoding used in CompactSyntheticJournal.finish, not stable JSON.
const journalHash = async (v: unknown) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(v)))), b => b.toString(16).padStart(2, '0')).join('');
const stableHash = async (v: unknown) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stable(v)))), b => b.toString(16).padStart(2, '0')).join('');
export interface CanonicalFinalizationInput {
  ready: CompactReady;
  coverageReference: CanonicalCoverageReference;
  courseArtifactReference: CanonicalCourseArtifactReference;
}
export interface CanonicalFinalizationProof {
  readonly diagnostics: Readonly<{ cycleId: string; runId: number; covered: number; pushed: number; deferred: number; journalGeneration: number; evidenceDigest: string }>;
}
interface Captured {
  input: CanonicalFinalizationInput; source: CanonicalCycleState; snapshot: string;
  courseIds: number[]; assignmentIds: number[]; pushed: number; deferred: number; used: boolean;
}
export class SyntheticCanonicalFinalizer {
  private readonly db;
  private readonly proofs = new WeakMap<CanonicalFinalizationProof, Captured>();
  constructor(private readonly storage: DurableSqlStorage, private readonly dependencies: StoreDependencies) { this.db = createDurableSqlDatabase(storage); }
  private document(table: string): string {
    const row = this.db.prepare(`SELECT document FROM ${table} WHERE slot=1`).get() as { document: string } | undefined;
    if (!row) fail('invalid'); return row.document;
  }
  private snapshot(courseIds: number[], assignmentIds: number[]): string {
    return stable({
      documents: ['synthetic_canonical_cycle_v1', 'synthetic_canonical_coverage_v1', 'synthetic_canonical_course_artifact_v1',
        'synthetic_canonical_course_projection_v1', 'synthetic_canonical_projection_v1', 'synthetic_compact_journal_v2', 'synthetic_compact_coordinator_v2'].map(t => [t, this.document(t)]),
      runs: this.db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').all(),
      entries: this.db.prepare('SELECT * FROM synthetic_canonical_coverage_entries_v1 ORDER BY assignment_id').all(),
      outcomes: this.db.prepare('SELECT * FROM synthetic_canonical_coverage_outcomes_v1 ORDER BY assignment_id').all(),
      courses: courseIds.map(id => this.db.prepare('SELECT * FROM courses WHERE canvas_id=?').get(id) ?? null),
      assignments: assignmentIds.map(id => this.db.prepare('SELECT * FROM assignments WHERE canvas_id=?').get(id) ?? null),
      pending: courseIds.map(id => this.db.prepare('SELECT p.* FROM pending_assignment_projections p JOIN assignments a ON a.canvas_id=p.assignment_id WHERE a.course_id=? ORDER BY p.assignment_id').all(id)),
    });
  }
  /** Only successful same-storage verification issues a proof. Clones, caller
   * booleans and deserialized diagnostics never become publication authority. */
  async prepare(input: CanonicalFinalizationInput): Promise<CanonicalFinalizationProof> {
    const request = structuredClone(input), cycle = request.coverageReference;
    const source = await new SyntheticCanonicalCycle(this.storage, this.dependencies).inspect();
    if (!source || source.phase !== 'source_complete' || source.status !== 'source_complete' || source.cycleId !== cycle.cycleId || source.revision !== cycle.revision || source.runId !== cycle.runId) fail('source');
    const ledger = new SyntheticCanonicalCoverage(this.storage, this.dependencies);
    const coverage = await ledger.inspect(cycle);
    if (!coverage.courseArtifactReference || !same(coverage.courseArtifactReference, request.courseArtifactReference) || coverage.entries.length !== coverage.outcomes.length) fail('coverage');
    const courses = new SyntheticCanonicalCourseProjector(this.storage);
    const mappings = await courses.rehydrateMappings(request.courseArtifactReference);
    const context = coverage.context;
    const observed = mappings.map(m => ({ courseId: m.plan.courseId, coursePageId: m.coursePageId, courseLabel: m.plan.courseLabel, domain: m.plan.domain })).sort((a,b) => a.courseId-b.courseId);
    if (!same(observed, context.observedCourses) || mappings.some(m => !same(m.plan.binding, context.binding) || !same(m.plan.destinations, context.destinations))) fail('course');
    const verifyContext = (_cycle: unknown, candidate: unknown, artifact?: Readonly<CanonicalCourseArtifactReference>) => {
      if (!same(candidate, context) || !same(artifact, request.courseArtifactReference)) return false;
      courses.assertMappingArtifact(mappings, request.courseArtifactReference); return true;
    };
    const attempted = coverage.outcomes.map(o => o.assignmentId).sort((a,b) => a-b);
    const checkPlan: CanonicalPendingPlan = { mode: 'dummy', ...context, maxOperations: 20, attemptedAssignmentIds: attempted, operations: [], hasMore: false, planDigest: '0'.repeat(64) };
    ledger.assertPlan(cycle, checkPlan, verifyContext);
    const courseIds = context.observedCourses.map(c => c.courseId), assignmentIds = coverage.entries.map(e => e.assignmentId);
    const snapshot = this.snapshot(courseIds, assignmentIds);
    const journal = JSON.parse(this.document('synthetic_compact_journal_v2')) as CompactState;
    const helper = JSON.parse(this.document('synthetic_canonical_projection_v1')) as CanonicalProjectionState;
    const coordinator = JSON.parse(this.document('synthetic_compact_coordinator_v2')) as CompactCoordinatorState;
    const ready = request.ready;
    if (journal.schemaVersion !== 2 || journal.active !== null || !journal.latestTerminal || !same(journal.binding, context.binding) ||
        journal.generation !== journal.latestTerminal.generation + 1 || journal.rootDigest !== journal.latestTerminal.rootDigest ||
        !same(ready.terminal, journal.latestTerminal) || ready.reference.journalGeneration !== journal.generation || ready.reference.journalRootDigest !== journal.rootDigest) fail('journal');
    const active = coordinator.active;
    if (coordinator.schemaVersion !== 2 || !same(coordinator.binding, context.binding) || coordinator.phase !== 'running' || !active || active.kind !== 'run' ||
        !active.expected || active.triggerId !== ready.terminal!.triggerId || active.planDigest !== ready.terminal!.planDigest ||
        coordinator.generation + 1 !== journal.generation || active.expected.journalGeneration !== coordinator.generation ||
        active.nextCursorId !== ready.reference.cursorId || active.expected.artifactId !== ready.reference.artifactId || active.expected.artifactDigest !== ready.reference.artifactDigest) fail('coordinator');
    const sourceCycle = { cycleId: cycle.cycleId, revision: cycle.revision, runId: cycle.runId };
    if (helper.version !== 1 || helper.phase !== 'terminal' || !same(helper.cycle, sourceCycle) || !same(helper.coverageReference, cycle) ||
        helper.generation !== journal.latestTerminal.generation || helper.journalPlanDigest !== journal.latestTerminal.planDigest || !same(helper.terminal, journal.latestTerminal) ||
        !same(helper.attemptedAssignmentIds, attempted) || !same({ binding: helper.plan.binding, destinations: helper.plan.destinations, observedCourses: helper.plan.observedCourses }, context) ||
        helper.plan.hasMore !== false || ready.receiptId !== `SYNTHETIC_projection_batch_${helper.generation}_${helper.plan.planDigest}`) fail('projection');
    const { planDigest, ...planContent } = helper.plan;
    if (await stableHash(planContent) !== planDigest) fail('projection');
    const entries = new Map(coverage.entries.map(e => [e.assignmentId, e]));
    const generations = new Map<number, CanonicalCoverageOutcome[]>();
    for (const outcome of coverage.outcomes) {
      if (!entries.has(outcome.assignmentId) || outcome.requestsUsed < 1 || outcome.receiptId !== `SYNTHETIC_projection_${outcome.generation}_${outcome.index}_${outcome.requestDigest}`) fail('coverage');
      const group = generations.get(outcome.generation) ?? []; group.push(outcome); generations.set(outcome.generation, group);
    }
    let prior = mappings.at(-1)!.terminal!;
    // Course mappings may be stored in projection order rather than course-ID order.
    if (!prior) fail('course');
    const terminals = new Map<number, CompactTerminal>();
    const ordered = [...generations.entries()].sort((a,b) => a[0]-b[0]);
    for (const [generation, unsorted] of ordered) {
      const outcomes = unsorted.sort((a,b) => a.index-b.index);
      if (generation !== prior.generation + 1 || outcomes.length > 20 || outcomes.some((o,i) => o.index !== i || o.planDigest !== outcomes[0]!.planDigest || o.journalPlanDigest !== outcomes[0]!.journalPlanDigest)) fail('journal');
      const operations = outcomes.map(o => { const entry = entries.get(o.assignmentId)!; return { kind: entry.kind, targetId: entry.targetId, requestDigest: entry.requestDigest }; });
      const computedPlan = await compactPlanDigest(context.binding, generation, operations);
      if (computedPlan !== outcomes[0]!.journalPlanDigest) fail('journal');
      const receiptDigest = await journalHash(outcomes.map(o => ({ status: 'succeeded', receipt: { receiptId: o.receiptId } })));
      const summary = { generation, triggerId: compactTriggerId(generation), planDigest: computedPlan, receiptDigest };
      prior = { ...summary, rootDigest: await journalHash({ schema: 'synthetic-compact-v2', previousRoot: prior.rootDigest, terminal: summary }) };
      terminals.set(generation, prior);
    }
    // An explicit final zero-effect helper batch is permitted. Missing/intervening
    // refresh or other empty generations are not guessed or skipped.
    if (prior.generation + 1 === journal.latestTerminal.generation) {
      if (helper.plan.operations.length !== 0 || helper.outcomes.length !== 0) fail('journal');
      const generation = prior.generation + 1;
      const summary = { generation, triggerId: compactTriggerId(generation), planDigest: await compactPlanDigest(context.binding, generation, []), receiptDigest: await journalHash([]) };
      prior = { ...summary, rootDigest: await journalHash({ schema: 'synthetic-compact-v2', previousRoot: prior.rootDigest, terminal: summary }) };
      terminals.set(generation, prior);
    }
    if (!same(prior, journal.latestTerminal)) fail('journal');
    const lastOutcomes = (generations.get(helper.generation) ?? []).sort((a,b) => a.index-b.index);
    if (!same(helper.plan.operations, lastOutcomes.map(o => entries.get(o.assignmentId))) ||
        !same(helper.plan.attemptedAssignmentIds ?? [], coverage.outcomes.filter(o => o.generation < helper.generation).map(o => o.assignmentId).sort((a,b) => a-b)) ||
        !same(helper.previousTerminal, terminals.get(helper.generation - 1) ?? null)) fail('projection');
    const expectedOutcomes = lastOutcomes.map(o => ({ index: o.index, assignmentId: o.assignmentId, revision: o.revision, requestDigest: o.requestDigest,
      pageId: o.pageId, pushed: o.pushed, acknowledged: o.acknowledged, receiptId: o.receiptId, requestsUsed: o.requestsUsed }));
    if (!same(helper.outcomes, expectedOutcomes) || lastOutcomes.some(o => o.planDigest !== helper.plan.planDigest)) fail('projection');
    if (await compactPlanDigest(context.binding, coordinator.generation, active.plan) !== ready.terminal!.planDigest || !same(active.plan, helper.plan.operations.map(o => ({ kind: o.kind, targetId: o.targetId, requestDigest: o.requestDigest })))) fail('coordinator');
    const evidenceDigest = await stableHash(snapshot);
    ledger.assertPlan(cycle, checkPlan, verifyContext);
    if (this.snapshot(courseIds, assignmentIds) !== snapshot) fail('stale');
    const pushed = coverage.outcomes.filter(o => o.pushed).length, deferred = coverage.outcomes.length - pushed;
    const proof = Object.freeze({ diagnostics: Object.freeze({ cycleId: cycle.cycleId, runId: cycle.runId, covered: coverage.entries.length, pushed, deferred, journalGeneration: journal.generation, evidenceDigest }) });
    this.proofs.set(proof, { input: request, source, snapshot, courseIds, assignmentIds, pushed, deferred, used: false });
    return proof;
  }
  /** Only invoke from CompactSyntheticCoordinator's same-storage ready hook.
   * All writes roll back with coordinator ready and wait for its durability ack. */
  commit(proof: CanonicalFinalizationProof, context: Parameters<CompactReadyCommitHook>[0]): void {
    const captured = this.proofs.get(proof);
    if (!captured || captured.used) fail('unissued');
    if (context.storage !== this.storage) fail('storage');
    assertCompactReadyCommitContext(context, this.storage);
    if (!same(context.ready, captured.input.ready) || this.snapshot(captured.courseIds, captured.assignmentIds) !== captured.snapshot) fail('stale');
    const finishedAt = this.dependencies.now();
    if (typeof finishedAt !== 'string' || !Number.isFinite(Date.parse(finishedAt))) fail('invalid');
    const source: CanonicalCycleState = { ...captured.source, revision: captured.source.revision + 1, phase: 'finalized', status: 'finalized', finalization: {
      sourceRevision: captured.source.revision, finishedAt, changesPushed: captured.pushed, deferred: captured.deferred,
      coverageReference: captured.input.coverageReference, courseArtifactReference: captured.input.courseArtifactReference, ready: structuredClone(context.ready),
    } };
    validateCanonicalCycleState(source);
    if (this.db.prepare("UPDATE sync_runs SET finished_at=?, status='ok', courses_seen=?, assignments_seen=?, changes_pushed=?, error=NULL WHERE id=? AND status='running' AND finished_at IS NULL").run(
      finishedAt, source.coursesSeen, source.assignmentsSeen, captured.pushed, source.runId).changes !== 1) fail('stale');
    if (this.db.prepare('UPDATE synthetic_canonical_cycle_v1 SET document=? WHERE slot=1').run(JSON.stringify(source)).changes !== 1) fail('stale');
    captured.used = true;
  }
}
