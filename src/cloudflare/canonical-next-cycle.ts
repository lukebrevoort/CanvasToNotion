/** Dummy-only explicit transition after a verified finalized cycle. No scheduler,
 * token use, refresh, recovery, import, or provider dispatch. A rolling commitment
 * is bounded evidence, not a recoverable audit log or independent provider proof. */
import type { StoreDependencies } from '../store/core.js';
import { createDurableSqlDatabase } from './canonical-sql.js';
import { SyntheticCanonicalCycle, validateCanonicalCycleState, type CanonicalCycleState } from './canonical-cycle.js';
import { SyntheticCanonicalCoverage, type CanonicalCoverageOutcome } from './canonical-coverage.js';
import { compactPlanDigest, compactTriggerId, type CompactState, type CompactTerminal } from './compact-journal.js';
import { assertCompactReadyCommitContext, type CompactCoordinatorState, type CompactReady, type CompactReadyCommitHook, type CompactSyntheticCoordinator } from './compact-coordinator.js';
import type { DurableSqlStorage } from './sqlite-storage.js';
import type { SyntheticAuthStateRecord } from './auth-state.js';
import type { CanonicalProjectionState } from './canonical-project.js';

const SOURCE = 'synthetic_canonical_cycle_v1';
const ARCHIVE = 'synthetic_canonical_cycle_archive_v1';
const WORKING = ['synthetic_canonical_coverage_outcomes_v1', 'synthetic_canonical_coverage_entries_v1', 'synthetic_canonical_coverage_v1',
  'synthetic_canonical_course_projection_v1', 'synthetic_canonical_course_artifact_v1', 'synthetic_canonical_projection_v1'] as const;
const INVARIANTS = [SOURCE, ...WORKING, 'synthetic_auth_state', 'sync_runs', 'courses', 'assignments', 'snapshots', 'pending_assignment_projections', 'meta'] as const;
export class CanonicalNextCycleError extends Error {
  constructor(readonly code: 'invalid' | 'source' | 'working' | 'auth' | 'journal' | 'coordinator' | 'stale' | 'unissued' | 'storage') {
    super(`Synthetic canonical next cycle: ${code}`); this.name = 'CanonicalNextCycleError';
  }
}
function fail(code: CanonicalNextCycleError['code']): never { throw new CanonicalNextCycleError(code); }
function stable(v: any): string { if (v === null || typeof v !== 'object') return JSON.stringify(v); if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`; return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`; }
const same = (a: unknown,b: unknown) => stable(a) === stable(b);
const hash = async (v: unknown) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(v)))), b => b.toString(16).padStart(2,'0')).join('');
const stableHash = (v: unknown) => hashRaw(stable(v));
const hashRaw = async (v: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v))), b=>b.toString(16).padStart(2,'0')).join('');
export interface CanonicalNextCycleInput { syntheticOnly: true; cycleId: string; expectedGeneration: number; authGeneration: number; full?: boolean }
export interface CanonicalNextCycleProof {
  readonly diagnostics: Readonly<{ previousCycleId: string; previousRunId: number; nextCycleId: string; journalGeneration: number; evidenceDigest: string }>;
  readonly admission: Parameters<CompactSyntheticCoordinator['run']>[0];
  readonly receiptId: string;
}
interface Captured { input: CanonicalNextCycleInput; source: CanonicalCycleState; snapshot: string; journal: CompactState; coordinator: CompactCoordinatorState; ready: CompactReady; nextReady: CompactReady; archive: unknown; ids: number[]; used: boolean }
export class SyntheticCanonicalNextCycle {
  private readonly db;
  private readonly proofs = new WeakMap<CanonicalNextCycleProof, Captured>();
  constructor(private readonly storage: DurableSqlStorage, private readonly dependencies: StoreDependencies) { this.db = createDurableSqlDatabase(storage); }
  private rows(table: string): any[] { return this.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(); }
  private document(table: string): any { const rows = this.rows(table); if (rows.length !== 1 || rows[0].slot !== 1) fail('working'); return JSON.parse(rows[0].document); }
  private archive(): any { return this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(ARCHIVE) ? this.document(ARCHIVE) : null; }
  private snapshot(): string { return stable({ tables: INVARIANTS.map(t=>[t,this.rows(t)]), archive:this.archive() }); }
  async prepare(input: CanonicalNextCycleInput): Promise<CanonicalNextCycleProof> {
    const r = structuredClone(input);
    if (r.syntheticOnly !== true || !/^SYNTHETIC_[A-Za-z0-9_-]{1,100}$/.test(r.cycleId) || !Number.isSafeInteger(r.expectedGeneration) || r.expectedGeneration < 1 ||
        !Number.isSafeInteger(r.authGeneration) || r.authGeneration < 0 || r.full !== undefined && typeof r.full !== 'boolean') fail('invalid');
    const source = await new SyntheticCanonicalCycle(this.storage,this.dependencies).inspect();
    if (!source || source.phase !== 'finalized' || source.status !== 'finalized' || source.cycleId === r.cycleId) fail('source');
    const f = source.finalization!, ready = f.ready;
    const snapshot = this.snapshot();
    // inspect() yields before this snapshot is captured. Revalidate the exact
    // source AND its canonical run/coordinator after capture, so a mutation in
    // that first await gap cannot become our supposedly verified baseline.
    const capturedSource = await new SyntheticCanonicalCycle(this.storage,this.dependencies).inspect();
    if (!same(capturedSource,source)) fail('stale');
    const runs = this.rows('sync_runs');
    if (runs.some(run=>run.status === 'running') || runs.at(-1)?.id !== source.runId) fail('source');
    const gate = this.document('synthetic_compact_coordinator_v2') as CompactCoordinatorState;
    const journal = this.document('synthetic_compact_journal_v2') as CompactState;
    if (gate.schemaVersion !== 2 || gate.phase !== 'ready' || gate.active !== null || gate.generation !== r.expectedGeneration || !same(gate.ready,ready)) fail('coordinator');
    if (journal.schemaVersion !== 2 || journal.active !== null || journal.generation !== r.expectedGeneration || journal.generation !== ready.reference.journalGeneration ||
        journal.rootDigest !== ready.reference.journalRootDigest || !same(journal.latestTerminal,ready.terminal) || !same(journal.binding,gate.binding)) fail('journal');
    const auth = this.document('synthetic_auth_state') as SyntheticAuthStateRecord;
    if (auth.schemaVersion !== 1 || auth.status !== 'ready' || auth.generation !== r.authGeneration || auth.binding.syntheticOnly !== true ||
        !same({accountId:auth.binding.accountId,sourceId:auth.binding.sourceId,destinationId:auth.binding.destinationId},gate.binding) || !auth.envelope || auth.envelope.algorithm !== 'AES-GCM' || !/^[A-Za-z0-9+/]{16}$/.test(auth.envelope.iv) || !/^[A-Za-z0-9+/]+={0,2}$/.test(auth.envelope.ciphertext) || auth.envelope.ciphertext.length > 8192) fail('auth');
    // Metadata readiness is deliberately NOT a token validity or decryption check.
    const coverage = await new SyntheticCanonicalCoverage(this.storage,this.dependencies).inspect(f.coverageReference);
    if (!same(coverage.courseArtifactReference,f.courseArtifactReference) || coverage.entries.length !== coverage.outcomes.length ||
        coverage.outcomes.filter(o=>o.pushed).length !== f.changesPushed || coverage.outcomes.filter(o=>!o.pushed).length !== f.deferred || !same(coverage.context.binding,gate.binding)) fail('working');
    const ids = coverage.entries.map(e=>e.assignmentId);
    for (const entry of coverage.entries) {
      const outcome = coverage.outcomes.find(o=>o.assignmentId===entry.assignmentId)!;
      const pending = this.db.prepare('SELECT * FROM pending_assignment_projections WHERE assignment_id=?').get(entry.assignmentId) ?? null;
      if (!same(this.db.prepare('SELECT * FROM assignments WHERE canvas_id=?').get(entry.assignmentId),entry.row) ||
          !same(pending,outcome.acknowledged ? null : entry.pending)) fail('working');
    }
    for (const course of coverage.context.observedCourses) {
      const pending = this.db.prepare('SELECT p.assignment_id FROM pending_assignment_projections p JOIN assignments a ON a.canvas_id=p.assignment_id WHERE a.course_id=?').all(course.courseId) as {assignment_id:number}[];
      if (pending.some(p=>!ids.includes(p.assignment_id))) fail('working');
    }
    const artifact = this.document('synthetic_canonical_course_artifact_v1'), courses = this.document('synthetic_canonical_course_projection_v1');
    const cycle = {cycleId:source.cycleId,revision:f.sourceRevision,runId:source.runId};
    const {artifactDigest,...artifactContent} = artifact;
    if (artifact.version !== 1 || artifact.artifactId !== f.courseArtifactReference.artifactId || artifactDigest !== f.courseArtifactReference.artifactDigest ||
        artifactDigest !== await hash(stable(artifactContent)) || artifact.mappingsDigest !== await hash(stable(artifact.mappings)) ||
        !same(artifact.cycle,cycle) || courses.version !== 1 || courses.phase !== 'terminal' || !same(courses.cycle,cycle) || !same(courses.mappings,artifact.mappings) || !same(courses.terminal,artifact.courseTerminal)) fail('working');
    const {finalization:_,...priorSource} = source;
    const expectedPriorSource = {...priorSource,revision:f.sourceRevision,phase:'source_complete',status:'source_complete'};
    const sourceCapture = JSON.parse(artifact.sourceSnapshot);
    if (!same(sourceCapture.source,expectedPriorSource) || sourceCapture.run.id !== source.runId || sourceCapture.run.started_at !== source.startedAt || sourceCapture.run.status !== 'running' || sourceCapture.run.finished_at !== null ||
        !same(artifact.mappings.map((m:any)=>m.plan.courseId).sort((a:number,b:number)=>a-b),source.courses.map(c=>c.id).sort((a,b)=>a-b))) fail('working');
    for (const m of artifact.mappings) if (!same(this.db.prepare('SELECT * FROM courses WHERE canvas_id=?').get(m.plan.courseId),m.plan.row) || m.plan.sourceSnapshot !== artifact.sourceSnapshot || !same(m.plan.cycle,cycle)) fail('working');
    const projection = this.document('synthetic_canonical_projection_v1') as CanonicalProjectionState;
    if (projection.version !== 1 || projection.phase !== 'terminal' || !same(projection.cycle,cycle) || !same(projection.coverageReference,f.coverageReference) ||
        !same(projection.terminal,ready.terminal) || projection.plan.hasMore !== false || !same(projection.attemptedAssignmentIds,ids)) fail('working');
    // Reconstruct every assignment generation from the sealed course anchor.
    // Unknown/intervening generations and incomplete helper records are not
    // cleanup authority, even when their status strings claim completion.
    const observed = artifact.mappings.map((m:any)=>({courseId:m.plan.courseId,coursePageId:m.coursePageId,courseLabel:m.plan.courseLabel,domain:m.plan.domain})).sort((a:any,b:any)=>a.courseId-b.courseId);
    if (!same(observed,coverage.context.observedCourses) || artifact.mappings.some((m:any)=>!same(m.plan.binding,coverage.context.binding)||!same(m.plan.destinations,coverage.context.destinations))) fail('working');
    const {planDigest,...planContent} = projection.plan;
    if (await stableHash(planContent) !== planDigest || !same({binding:projection.plan.binding,destinations:projection.plan.destinations,observedCourses:projection.plan.observedCourses},coverage.context)) fail('working');
    const groups = new Map<number,CanonicalCoverageOutcome[]>();
    for (const o of coverage.outcomes) {
      if (o.requestsUsed < 1 || o.receiptId !== `SYNTHETIC_projection_${o.generation}_${o.index}_${o.requestDigest}`) fail('working');
      const group = groups.get(o.generation) ?? []; group.push(o); groups.set(o.generation,group);
    }
    let prior: CompactTerminal = artifact.courseTerminal;
    const terminals = new Map<number,CompactTerminal>();
    for (const [generation,group] of [...groups].sort((a,b)=>a[0]-b[0])) {
      group.sort((a,b)=>a.index-b.index);
      if (generation !== prior.generation+1 || group.length > 20 || group.some((o,i)=>o.index!==i||o.planDigest!==group[0]!.planDigest||o.journalPlanDigest!==group[0]!.journalPlanDigest)) fail('journal');
      const operations = group.map(o=>{const entry=coverage.entries.find(e=>e.assignmentId===o.assignmentId)!;return {kind:entry.kind,targetId:entry.targetId,requestDigest:entry.requestDigest};});
      const computedPlan = await compactPlanDigest(gate.binding,generation,operations);
      if (computedPlan !== group[0]!.journalPlanDigest) fail('journal');
      const summary = {generation,triggerId:compactTriggerId(generation),planDigest:computedPlan,receiptDigest:await hash(group.map(o=>({status:'succeeded',receipt:{receiptId:o.receiptId}})))};
      prior={...summary,rootDigest:await hash({schema:'synthetic-compact-v2',previousRoot:prior.rootDigest,terminal:summary})};terminals.set(generation,prior);
    }
    if (prior.generation+1 === journal.latestTerminal!.generation) {
      if (projection.plan.operations.length || projection.outcomes.length) fail('journal');
      const generation = prior.generation+1;
      const summary={generation,triggerId:compactTriggerId(generation),planDigest:await compactPlanDigest(gate.binding,generation,[]),receiptDigest:await hash([])};
      prior={...summary,rootDigest:await hash({schema:'synthetic-compact-v2',previousRoot:prior.rootDigest,terminal:summary})};terminals.set(generation,prior);
    }
    const last=groups.get(projection.generation)??[];
    if (!same(prior,journal.latestTerminal) || projection.generation!==prior.generation || projection.journalPlanDigest!==prior.planDigest ||
        ready.receiptId!==`SYNTHETIC_projection_batch_${projection.generation}_${projection.plan.planDigest}` ||
        !same(projection.plan.operations,last.map(o=>coverage.entries.find(e=>e.assignmentId===o.assignmentId))) ||
        !same(projection.plan.attemptedAssignmentIds??[],coverage.outcomes.filter(o=>o.generation<projection.generation).map(o=>o.assignmentId).sort((a,b)=>a-b)) ||
        !same(projection.previousTerminal,terminals.get(projection.generation-1)??null) || last.some(o=>o.planDigest!==projection.plan.planDigest) ||
        !same(projection.outcomes,last.map(o=>({index:o.index,assignmentId:o.assignmentId,revision:o.revision,requestDigest:o.requestDigest,pageId:o.pageId,pushed:o.pushed,acknowledged:o.acknowledged,receiptId:o.receiptId,requestsUsed:o.requestsUsed})))) fail('working');
    const generation = r.expectedGeneration;
    const summary = {generation,triggerId:compactTriggerId(generation),planDigest:await compactPlanDigest(gate.binding,generation,[]),receiptDigest:await hash([])};
    const terminal: CompactTerminal = {...summary,rootDigest:await hash({schema:'synthetic-compact-v2',previousRoot:journal.rootDigest,terminal:summary})};
    const receiptId = `SYNTHETIC_next_cycle_${generation}`, nextCursorId = `SYNTHETIC_cycle_${generation}`;
    const nextReady: CompactReady = {reference:{...ready.reference,cursorId:nextCursorId,journalGeneration:generation+1,journalRootDigest:terminal.rootDigest},terminal,receiptId};
    const previous = this.archive();
    if (previous && (previous.version !== 1 || !Number.isSafeInteger(previous.completedCycles) || previous.completedCycles < 1 || previous.completedCycles >= Number.MAX_SAFE_INTEGER - 1 || !/^[a-f0-9]{64}$/.test(previous.rootDigest) || previous.latest.runId >= source.runId)) fail('working');
    const evidenceDigest = await stableHash(snapshot);
    const latest = {cycleId:source.cycleId,runId:source.runId,startedAt:source.startedAt,finishedAt:f.finishedAt,coursesSeen:source.coursesSeen,assignmentsSeen:source.assignmentsSeen,changesPushed:f.changesPushed,deferred:f.deferred,coverageReference:f.coverageReference,courseArtifactReference:f.courseArtifactReference,ready,evidenceDigest};
    const archive = {version:1,completedCycles:(previous?.completedCycles ?? 0)+1,rootDigest:await stableHash({schema:'synthetic-canonical-cycle-archive-v1',previousRoot:previous?.rootDigest ?? '0'.repeat(64),latest}),latest};
    if (new TextEncoder().encode(JSON.stringify(archive)).byteLength > 16384) fail('invalid');
    if (this.snapshot() !== snapshot || !same(this.document('synthetic_compact_coordinator_v2'),gate) || !same(this.document('synthetic_compact_journal_v2'),journal)) fail('stale');
    const admission = Object.freeze({triggerId:summary.triggerId,expected:Object.freeze(structuredClone(ready.reference)),nextCursorId,plan:Object.freeze([]) as unknown as []});
    const proof = Object.freeze({diagnostics:Object.freeze({previousCycleId:source.cycleId,previousRunId:source.runId,nextCycleId:r.cycleId,journalGeneration:generation,evidenceDigest}),admission,receiptId});
    this.proofs.set(proof,{input:r,source,snapshot,journal,coordinator:gate,ready,nextReady,archive,ids,used:false}); return proof;
  }
  commit(proof: CanonicalNextCycleProof, context: Parameters<CompactReadyCommitHook>[0]): void {
    const c = this.proofs.get(proof); if (!c || c.used) fail('unissued');
    if (context.storage !== this.storage) fail('storage'); assertCompactReadyCommitContext(context,this.storage);
    if (!same(context.ready,c.nextReady) || this.snapshot() !== c.snapshot) fail('stale');
    const gate = this.document('synthetic_compact_coordinator_v2') as CompactCoordinatorState;
    const journal = this.document('synthetic_compact_journal_v2') as CompactState;
    if (gate.schemaVersion !== 2 || !same(gate.binding,c.coordinator.binding) || gate.phase !== 'running' || gate.generation !== c.input.expectedGeneration || !same(gate.ready,c.ready) || !gate.active || gate.active.kind !== 'run' ||
        !same(gate.active.expected,c.ready.reference) || gate.active.triggerId !== proof.admission.triggerId || gate.active.nextCursorId !== proof.admission.nextCursorId ||
        gate.active.importReference !== null || gate.active.plan.length !== 0 || gate.active.planDigest !== c.nextReady.terminal!.planDigest || !same(gate.binding,journal.binding)) fail('coordinator');
    if (journal.schemaVersion !== 2 || !same(journal,{...c.journal,generation:c.nextReady.reference.journalGeneration,rootDigest:c.nextReady.reference.journalRootDigest,latestTerminal:c.nextReady.terminal,active:null}) || journal.active !== null || journal.generation !== c.nextReady.reference.journalGeneration || journal.rootDigest !== c.nextReady.reference.journalRootDigest || !same(journal.latestTerminal,c.nextReady.terminal)) fail('journal');
    const startedAt = this.dependencies.now(); if (typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt)) || Date.parse(startedAt) < Date.parse(c.source.finalization!.finishedAt)) fail('invalid');
    const runId = Number(this.db.prepare('INSERT INTO sync_runs(started_at) VALUES(?)').run(startedAt).lastInsertRowid);
    const source: CanonicalCycleState = {schemaVersion:1,syntheticOnly:true,cycleId:c.input.cycleId,revision:0,status:'ready',phase:'me',runId,startedAt,since:c.input.full ? null : c.source.startedAt,full:c.input.full ?? false,userId:null,courses:[],courseIndex:0,groups:[],page:null,staged:null,coursesSeen:0,assignmentsSeen:0,fallbackUnavailable:0};
    validateCanonicalCycleState(source);
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${ARCHIVE}(slot INTEGER PRIMARY KEY CHECK(slot=1),document TEXT NOT NULL)`);
    this.db.prepare(`INSERT INTO ${ARCHIVE} VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document`).run(JSON.stringify(c.archive));
    // Only exact, verified cycle working identities, in foreign-key order. Never
    // drop tables, clear unresolved evidence, or prune canonical/history rows.
    for (const table of WORKING.slice(0,2)) for (const id of c.ids) if (this.db.prepare(`DELETE FROM ${table} WHERE assignment_id=?`).run(id).changes !== 1) fail('stale');
    for (const table of WORKING.slice(2)) if (this.db.prepare(`DELETE FROM ${table} WHERE slot=1`).run().changes !== 1) fail('stale');
    if (this.db.prepare(`UPDATE ${SOURCE} SET document=? WHERE slot=1`).run(JSON.stringify(source)).changes !== 1) fail('stale');
    c.used = true;
  }
}
