/** Dummy-only canonical course prerequisite. One course per fresh admission.
 * No assignment acknowledgment, global success, refresh, recovery or replay.
 * Trusted owner serializes canonical writers. Returned mappings are evidence,
 * not permission to bypass aggregate admission or provider verification.
 * Direct verification requires the latest journal terminal be the final course
 * terminal. Explicit immutable sealing records that verification before journal
 * advancement; its rehydrated context proof never grants execution authority.
 * Empty-course cycles are not sealable here: they need a separate verified
 * empty-scope aggregate protocol, never a fabricated course mutation receipt. */
import type { Client } from '@notionhq/client';
import { upsertCoursePage, type ProjectionDestinations } from '../notion/projector-core.js';
import { createDurableSqlDatabase } from './canonical-sql.js';
import type { DurableSqlStorage } from './sqlite-storage.js';
import { createCompactAuthJournal } from './compact-auth.js';
import { compactPlanDigest, type CompactBinding, type CompactHandle, type CompactSyntheticJournal, type CompactTerminal } from './compact-journal.js';
import type { SyntheticAuthStateAdapter } from './auth-state.js';
import { SyntheticJsonTransport } from './transport.js';
import { createSyntheticNotionClient } from './notion-client.js';
import type { CanonicalProjectionCycle } from './canonical-project.js';
const TABLE = 'synthetic_canonical_course_projection_v1';
const ARTIFACT_TABLE = 'synthetic_canonical_course_artifact_v1';
export interface CanonicalCourseArtifactReference { artifactId: string; artifactDigest: string }
interface CourseArtifact { version: 1; artifactId: string; cycle: CanonicalProjectionCycle; mappings: CanonicalCourseMapping[]; mappingsDigest: string; courseTerminal: CompactTerminal; sourceSnapshot: string; artifactDigest: string }
type CourseRow = { canvas_id: number; name: string; course_code: string | null; term_id: number | null; start_at: string | null; end_at: string | null; active: number; [key: string]: unknown };
export interface CanonicalCourseRequest { mode: 'dummy'; cycle: CanonicalProjectionCycle; binding: CompactBinding; destinations: ProjectionDestinations; courseId: number; courseLabel: string; domain: 'dummy.invalid' }
export interface CanonicalCoursePlan extends CanonicalCourseRequest { row: CourseRow; sourceSnapshot: string; kind: 'write'; targetId: string; requestDigest: string }
export interface CanonicalCourseMapping { plan: CanonicalCoursePlan; coursePageId: string; generation: number; requestsUsed: number; receiptId: string; previousRoot: string; terminal: CompactTerminal | null }
export interface CanonicalCourseState { version: 1; cycle: CanonicalProjectionCycle; phase: 'running' | 'terminal'; generation: number; mappings: CanonicalCourseMapping[]; pendingPlan: CanonicalCoursePlan; terminal: CompactTerminal | null }
function fail(reason: string): never { throw Error(`Synthetic canonical course projection: ${reason}`); }
const stable = (v: any): string => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(stable).join(',')}]` : `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
const equal = (a: unknown, b: unknown) => stable(a) === stable(b);
const freeze = <T>(v: T): T => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
const hash = async (v: unknown) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(v)))), b => b.toString(16).padStart(2, '0')).join('');
const issued = new WeakSet<CanonicalCoursePlan>();
const synthetic = (v: unknown) => typeof v === 'string' && /^SYNTHETIC_[A-Za-z0-9_.:-]{1,180}$/.test(v);
function capture(storage: DurableSqlStorage, r: CanonicalCourseRequest) {
  const db = createDurableSqlDatabase(storage);
  const sourceRow = db.prepare('SELECT document FROM synthetic_canonical_cycle_v1 WHERE slot=1').get() as { document: string } | undefined;
  const source = sourceRow ? JSON.parse(sourceRow.document) : null;
  const run = db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get() as any;
  if (!source || source.schemaVersion !== 1 || source.syntheticOnly !== true || source.phase !== 'source_complete' || source.status !== 'source_complete' ||
      source.cycleId !== r.cycle.cycleId || source.revision !== r.cycle.revision || source.runId !== r.cycle.runId ||
      !Array.isArray(source.courses) || source.courses.length > 200 || new Set(source.courses.map((c: any) => c.id)).size !== source.courses.length ||
      source.courses.some((c: any) => !Number.isSafeInteger(c.id) || c.id < 990000000 || c.id > 990999999) ||
      !source.courses.some((c: any) => c.id === r.courseId) || !run || run.id !== r.cycle.runId || run.status !== 'running' || run.finished_at !== null || run.started_at !== source.startedAt) fail('source');
  const row = db.prepare('SELECT * FROM courses WHERE canvas_id=?').get(r.courseId) as CourseRow | undefined;
  if (!row || row.active !== 1 || !/^(?:dummy-|SYNTHETIC_)/.test(row.name)) fail('scope');
  return { row, sourceSnapshot: stable({ source, run }) };
}
export async function planCanonicalCourseProjection(storage: DurableSqlStorage, input: CanonicalCourseRequest): Promise<CanonicalCoursePlan> {
  const r = structuredClone(input);
  if (r.mode !== 'dummy' || r.domain !== 'dummy.invalid' || !Number.isSafeInteger(r.courseId) || r.courseId < 990000000 || r.courseId > 990999999 ||
      !synthetic(r.cycle?.cycleId) || !Number.isSafeInteger(r.cycle.revision) || r.cycle.revision < 0 || !Number.isSafeInteger(r.cycle.runId) || r.cycle.runId < 1 ||
      !r.binding || !r.destinations || !Object.values(r.binding).every(synthetic) || !Object.values(r.destinations).every(synthetic) ||
      Object.keys(r.binding).sort().join(',') !== 'accountId,destinationId,sourceId' || Object.keys(r.destinations).sort().join(',') !== 'assignmentsDbId,assignmentsDsId,coursesDbId,coursesDsId' ||
      !/^(?:dummy-|SYNTHETIC_)[A-Za-z0-9_.: -]{1,180}$/.test(r.courseLabel)) fail('invalid');
  const observed = capture(storage, r);
  if (r.courseLabel !== (observed.row.course_code?.trim() || observed.row.name)) fail('label');
  const content = { ...r, ...observed, kind: 'write' as const, targetId: `SYNTHETIC_course_${r.courseId}` };
  const plan = freeze({ ...content, requestDigest: await hash(stable(content)) });
  if (!equal(capture(storage, r), observed)) fail('stale');
  if (new TextEncoder().encode(JSON.stringify(plan)).byteLength > 32768) fail('capacity');
  issued.add(plan); return plan;
}
function validate(storage: DurableSqlStorage, plan: CanonicalCoursePlan) {
  if (!issued.has(plan) || !equal(capture(storage, plan), { row: plan.row, sourceSnapshot: plan.sourceSnapshot })) fail('stale');
}
export interface RunCanonicalCourseRequest {
  plan: CanonicalCoursePlan; handle: CompactHandle; journal: CompactSyntheticJournal; auth: SyntheticAuthStateAdapter; authGeneration: number;
  previousTerminal?: CompactTerminal; nowMs: () => number; minValidityMs: number; requestBudget: number; timeoutMs: number; operationTimeoutMs: number; maxResponseBytes: number;
  fetch: typeof fetch; verifyResult: (plan: CanonicalCoursePlan, pageId: string) => Promise<boolean>;
}
export class SyntheticCanonicalCourseProjector {
  private artifactProofs = new WeakMap<readonly CanonicalCourseMapping[], { reference: CanonicalCourseArtifactReference; artifactSnapshot: string; courseSnapshot: string }>();
  private verified = new WeakMap<readonly CanonicalCourseMapping[], string>();
  private db; private failed = false; private tail: Promise<void> = Promise.resolve();
  constructor(private storage: DurableSqlStorage) { this.db = createDurableSqlDatabase(storage); }
  private read(): CanonicalCourseState | undefined {
    if (!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(TABLE)) return undefined;
    const row = this.db.prepare(`SELECT document FROM ${TABLE} WHERE slot=1`).get() as { document: string } | undefined;
    return row ? JSON.parse(row.document) : undefined;
  }
  private put(state: CanonicalCourseState) {
    const document = JSON.stringify(state);
    if (state.mappings.length > 200 || new TextEncoder().encode(document).byteLength > 1048576) fail('capacity');
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE}(slot INTEGER PRIMARY KEY CHECK(slot=1),document TEXT NOT NULL)`);
    this.db.prepare(`INSERT INTO ${TABLE} VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document`).run(document);
  }
  private async commit<T>(fn: () => T) { if (this.failed) fail('blocked'); try { const value = this.storage.transactionSync(fn); await this.storage.sync(); return value; } catch { this.failed = true; return fail('uncertain'); } }
  async inspect() { await this.tail; return structuredClone(this.read()); }
  /** Verify bounded receipt/root chain against the live journal before using mappings.
   * Returned object identity is local-only; deserialize/import never grants trust. */
  async verifyMappings(journal: CompactSyntheticJournal): Promise<readonly CanonicalCourseMapping[]> {
    const state = this.read(); const current = await journal.inspect();
    if (this.failed || current.active && current.active.phase !== 'admitted' || !state || state.version !== 1 || state.phase !== 'terminal' || !state.terminal || !equal(state.terminal, current.latestTerminal) || current.rootDigest !== state.terminal.rootDigest || current.generation !== state.generation + 1 || !state.mappings.length || state.mappings.length > 200) fail('mapping');
    const seen = new Set<number>();
    for (const [index, mapping] of state.mappings.entries()) {
      const { receiptId, terminal, ...proof } = mapping;
      const { requestDigest, ...content } = mapping.plan;
      if (!terminal || seen.has(mapping.plan.courseId) || !equal(mapping.plan.cycle, state.cycle) || !equal(mapping.plan.binding, current.binding) ||
          !equal(capture(this.storage, mapping.plan), { row: mapping.plan.row, sourceSnapshot: mapping.plan.sourceSnapshot }) ||
          requestDigest !== await hash(stable(content)) || receiptId !== `SYNTHETIC_course_receipt_${await hash(stable(proof))}` ||
          terminal.generation !== mapping.generation || terminal.planDigest !== await compactPlanDigest(mapping.plan.binding, mapping.generation, [{ kind: 'write', targetId: mapping.plan.targetId, requestDigest }]) ||
          terminal.receiptDigest !== await hash([{ status: 'succeeded', receipt: { receiptId } }])) fail('mapping');
      const { rootDigest, ...summary } = terminal;
      if (rootDigest !== await hash({ schema: 'synthetic-compact-v2', previousRoot: mapping.previousRoot, terminal: summary }) ||
          index > 0 && (mapping.previousRoot !== state.mappings[index - 1]!.terminal!.rootDigest || mapping.generation !== state.mappings[index - 1]!.generation + 1)) fail('mapping');
      seen.add(mapping.plan.courseId);
    }
    if (!equal(state.mappings.at(-1)!.terminal, state.terminal) || !equal(await journal.inspect(), current) || !equal(this.read(), state)) fail('mapping');
    const result = freeze(structuredClone(state.mappings)); this.verified.set(result, stable(state)); this.assertMappings(result); return result;
  }
  /** Synchronous same-storage check for trusted aggregate verifyContext callbacks. */
  assertMappings(mappings: readonly CanonicalCourseMapping[]): void {
    const sealed = this.artifactProofs.get(mappings);
    if (sealed) { this.assertMappingArtifact(mappings, sealed.reference); return; }
    const expected = this.verified.get(mappings);
    if (!expected || stable(this.read()) !== expected) fail('mapping');
    for (const mapping of mappings) if (!equal(capture(this.storage, mapping.plan), { row: mapping.plan.row, sourceSnapshot: mapping.plan.sourceSnapshot })) fail('stale');
  }
  private artifact(): CourseArtifact | undefined {
    if (!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(ARTIFACT_TABLE)) return undefined;
    const row = this.db.prepare(`SELECT document FROM ${ARTIFACT_TABLE} WHERE slot=1`).get() as { document: string } | undefined;
    return row ? JSON.parse(row.document) : undefined;
  }
  /** Explicit one-time context seal while the live course terminal is verified.
   * This relies on trusted internal SQL provenance, not adversarial-DB signatures. */
  async sealMappings(journal: CompactSyntheticJournal, artifactId: string): Promise<CanonicalCourseArtifactReference> {
    if (!synthetic(artifactId) || this.artifact()) fail('artifact');
    const mappings = await this.verifyMappings(journal);
    const state = this.read()!;
    const sourceSnapshot = mappings[0]!.plan.sourceSnapshot;
    const observed = JSON.parse(sourceSnapshot).source.courses.map((c: any) => c.id).sort((a: number, b: number) => a - b);
    if (!equal(observed, mappings.map(m => m.plan.courseId).sort((a,b) => a-b)) || mappings.some(m => m.plan.sourceSnapshot !== sourceSnapshot)) fail('incomplete');
    const content = { version: 1 as const, artifactId, cycle: state.cycle, mappings: structuredClone([...mappings]), mappingsDigest: await hash(stable(mappings)), courseTerminal: state.terminal!, sourceSnapshot };
    const artifact: CourseArtifact = { ...content, artifactDigest: await hash(stable(content)) };
    const document = JSON.stringify(artifact); if (new TextEncoder().encode(document).byteLength > 1048576) fail('capacity');
    await this.commit(() => {
      this.assertMappings(mappings); if (this.artifact()) fail('artifact');
      // Same-storage live-terminal check closes the asynchronous hashing window.
      const row = this.db.prepare('SELECT document FROM synthetic_compact_journal_v2 WHERE slot=1').get() as { document: string } | undefined;
      const live = row ? JSON.parse(row.document) : null;
      if (!live || live.active !== null || !equal(live.latestTerminal, artifact.courseTerminal) || live.rootDigest !== artifact.courseTerminal.rootDigest || live.generation !== state.generation + 1 || !equal(live.binding, mappings[0]!.plan.binding)) fail('journal');
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${ARTIFACT_TABLE}(slot INTEGER PRIMARY KEY CHECK(slot=1),document TEXT NOT NULL)`);
      this.db.prepare(`INSERT INTO ${ARTIFACT_TABLE} VALUES(1,?)`).run(document);
    });
    return Object.freeze({ artifactId, artifactDigest: artifact.artifactDigest });
  }
  /** Rehydrate only an explicit expected artifact; never infer or replace it. */
  async rehydrateMappings(reference: CanonicalCourseArtifactReference): Promise<readonly CanonicalCourseMapping[]> {
    const expected = structuredClone(reference);
    if (!synthetic(expected?.artifactId) || !/^[a-f0-9]{64}$/.test(expected.artifactDigest) || Object.keys(expected).sort().join(',') !== 'artifactDigest,artifactId') fail('artifact');
    const artifact = this.artifact(); const state = this.read();
    if (this.failed || !artifact || artifact.version !== 1 || artifact.artifactId !== expected.artifactId || artifact.artifactDigest !== expected.artifactDigest || !state || state.phase !== 'terminal' || !equal(state.cycle, artifact.cycle) || !equal(state.mappings, artifact.mappings) || !equal(state.terminal, artifact.courseTerminal)) fail('artifact');
    const { artifactDigest, ...content } = artifact;
    if (artifactDigest !== await hash(stable(content)) || artifact.mappingsDigest !== await hash(stable(artifact.mappings)) || !equal(this.artifact(), artifact) || !equal(this.read(), state)) fail('artifact');
    const result = freeze(structuredClone(artifact.mappings));
    this.artifactProofs.set(result, { reference: expected, artifactSnapshot: stable(artifact), courseSnapshot: stable(state) });
    this.assertMappingArtifact(result, expected); return result;
  }
  /** Synchronous trusted aggregate context check, including exact expected ref. */
  assertMappingArtifact(mappings: readonly CanonicalCourseMapping[], reference: CanonicalCourseArtifactReference): void {
    const proof = this.artifactProofs.get(mappings);
    if (this.failed || !proof || !equal(proof.reference, reference) || stable(this.artifact()) !== proof.artifactSnapshot || stable(this.read()) !== proof.courseSnapshot) fail('artifact');
    for (const mapping of mappings) if (!equal(capture(this.storage, mapping.plan), { row: mapping.plan.row, sourceSnapshot: mapping.plan.sourceSnapshot })) fail('stale');
  }
  run(input: RunCanonicalCourseRequest): Promise<CanonicalCourseState> {
    const r = { ...input, handle: structuredClone(input.handle), previousTerminal: structuredClone(input.previousTerminal) };
    const work = this.tail.then(() => this.runOwned(r)); this.tail = work.then(() => undefined, () => undefined); return work;
  }
  private async runOwned(r: RunCanonicalCourseRequest): Promise<CanonicalCourseState> {
    if (this.failed) fail('blocked');
    if (!Number.isSafeInteger(r.operationTimeoutMs) || r.operationTimeoutMs < 1 || r.operationTimeoutMs > 299000 || !Number.isSafeInteger(r.minValidityMs) || r.minValidityMs < r.operationTimeoutMs + 1000 || r.minValidityMs > 300000 ||
        !Number.isSafeInteger(r.requestBudget) || r.requestBudget < 1 || r.requestBudget > 50 || !Number.isSafeInteger(r.timeoutMs) || r.timeoutMs < 1 || r.timeoutMs > 25000 || !Number.isSafeInteger(r.maxResponseBytes) || r.maxResponseBytes < 1 || r.maxResponseBytes > 1048576 || typeof r.fetch !== 'function' || typeof r.verifyResult !== 'function') fail('invalid');
    const deadline = performance.now() + r.operationTimeoutMs;
    const remaining = () => { const n = Math.floor(deadline - performance.now()); if (n < 1) fail('deadline'); return n; };
    try {
      validate(this.storage, r.plan);
      const before = await r.journal.inspect();
      const prior = this.read();
      if (prior && (prior.phase !== 'terminal' || !equal(prior.terminal, r.previousTerminal) || !equal(prior.terminal, before.latestTerminal) || !equal(prior.cycle, r.plan.cycle) || prior.generation + 1 !== r.handle.generation || prior.mappings.some(m => m.plan.courseId === r.plan.courseId))) fail('blocked');
      if (!prior && r.previousTerminal) fail('blocked');
      if (prior) await this.verifyMappings(r.journal);
      if (!equal(r.plan.binding, { accountId: r.handle.accountId, sourceId: r.handle.sourceId, destinationId: r.handle.destinationId })) fail('binding');
      if ((prior?.mappings.length ?? 0) >= 200 || new TextEncoder().encode(JSON.stringify(prior ?? {})).byteLength + new TextEncoder().encode(JSON.stringify(r.plan)).byteLength * 2 + 8192 > 1048576) fail('capacity');
      const intent = { kind: r.plan.kind, targetId: r.plan.targetId, requestDigest: r.plan.requestDigest, operationId: `SYNTHETIC_course_op_${r.handle.generation}` };
      const bridge = await createCompactAuthJournal({ journal: r.journal, handle: r.handle, operations: [intent] });
      await this.commit(() => { remaining(); validate(this.storage, r.plan); if (!equal(this.read(), prior)) fail('stale'); this.put({ version: 1, cycle: r.plan.cycle, phase: 'running', generation: r.handle.generation, mappings: prior?.mappings ?? [], pendingPlan: r.plan, terminal: null }); });
      const receipt = await r.auth.withAccessToken({ ...bridge, expectedGeneration: r.authGeneration, nowMs: r.nowMs, minValidityMs: r.minValidityMs, intent, use: async token => {
        if (!/^dummy-/.test(token)) fail('scope'); validate(this.storage, r.plan);
        const transport = new SyntheticJsonTransport({ syntheticOnly: true, origin: 'https://notion.invalid', fetch: async (input, init) => { remaining(); return r.fetch(input, init); }, requestBudget: r.requestBudget, timeoutMs: r.timeoutMs, operationTimeoutMs: remaining(), maxResponseBytes: r.maxResponseBytes });
        const pageId = await upsertCoursePage(createSyntheticNotionClient(transport) as unknown as Client, r.plan.row, r.plan.domain, r.plan.destinations);
        if (!/^(?:dummy-|SYNTHETIC_)[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/.test(pageId) || await r.verifyResult(r.plan, pageId) !== true) fail('verification');
        transport.assertOperationComplete(); remaining();
        const proof = { plan: r.plan, coursePageId: pageId, generation: r.handle.generation, requestsUsed: transport.state().used, previousRoot: before.rootDigest };
        const receiptId = `SYNTHETIC_course_receipt_${await hash(stable(proof))}`;
        await this.commit(() => { remaining(); validate(this.storage, r.plan); const state = this.read(); if (!state || state.phase !== 'running' || state.generation !== r.handle.generation || state.mappings.length !== (prior?.mappings.length ?? 0) || !equal(state.pendingPlan, r.plan)) fail('stale'); state.mappings.push({ ...proof, receiptId, terminal: null }); this.put(state); });
        transport.assertOperationComplete(); remaining(); return { receiptId };
      } });
      const evidence = this.read()!; const mapping = evidence.mappings.at(-1)!;
      const journal = await r.journal.inspect();
      if (receipt.receiptId !== mapping.receiptId || journal.active?.outcomes.length !== 1 || journal.active.outcomes[0]?.status !== 'succeeded' || journal.active.outcomes[0].receipt.receiptId !== receipt.receiptId) fail('receipt');
      validate(this.storage, r.plan); remaining();
      const terminal = await r.journal.finish(r.handle);
      await this.commit(() => { remaining(); validate(this.storage, r.plan); if (!equal(this.read(), evidence)) fail('stale'); evidence.phase = 'terminal'; evidence.terminal = terminal; mapping.terminal = terminal; this.put(evidence); });
      remaining(); return structuredClone(this.read()!);
    } catch { this.failed = true; return fail('uncertain'); }
  }
}
