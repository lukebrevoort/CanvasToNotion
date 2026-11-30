import { fitsSqlRow } from './sql-row-limit.js';
/** Immutable dummy-only per-cycle coverage evidence. No scheduling, dispatch,
 * journal admission, replay authority, recurrence or final run success.
 * Context verification is a prerequisite contract. A supplied immutable course
 * artifact reference is checksum-bound and retained; the trusted verifier must
 * rehydrate/assert that sealed artifact on restart. This ledger never creates
 * mapping authority, admits a journal run, or authorizes replay. */
import { createStore, type StoreDependencies, type PendingProjection } from "../store/core.js";
import { createDurableSqlDatabase } from "./canonical-sql.js";
import { planCanonicalPendingBatch, type CanonicalPendingPlan, type CanonicalPlannedOperation, type CanonicalPlanRequest } from "./canonical-plan.js";
import type { CanonicalProjectionCycle } from "./canonical-project.js";
import type { CanonicalCourseArtifactReference } from "./canonical-course-project.js";
import type { DurableSqlStorage } from "./sqlite-storage.js";

const HEADER = "synthetic_canonical_coverage_v1";
const ENTRIES = "synthetic_canonical_coverage_entries_v1";
const OUTCOMES = "synthetic_canonical_coverage_outcomes_v1";
export const CANONICAL_COVERAGE_LIMIT = 1000;
export const CANONICAL_COVERAGE_BYTES = 4 * 1024 * 1024;
export interface CanonicalCoverageReference extends CanonicalProjectionCycle {
  coverageId: string; checksum: string; count: number;
}
export type CanonicalCoverageContext = Pick<CanonicalPendingPlan, "binding" | "destinations" | "observedCourses">;
export interface CanonicalCoverageEvidence {
  generation: number; index: number; planDigest: string; journalPlanDigest: string;
  receiptId: string; pageId: string; pushed: boolean; requestsUsed: number;
}
export interface CanonicalCoverageOutcome extends CanonicalCoverageEvidence {
  coverageId: string; checksum: string; cycleId: string; cycleRevision: number; runId: number;
  assignmentId: number; revision: string; requestDigest: string; acknowledged: boolean;
}
interface Header { version: 1; reference: CanonicalCoverageReference; context: CanonicalCoverageContext; courseArtifactReference?: CanonicalCourseArtifactReference }
export interface CanonicalCoverageSnapshot extends Header {
  entries: CanonicalPlannedOperation[]; outcomes: CanonicalCoverageOutcome[];
}
export interface CanonicalCoverageCapture {
  cycle: CanonicalProjectionCycle;
  planRequest: CanonicalPlanRequest;
  courseArtifactReference?: CanonicalCourseArtifactReference;
  /** Trusted synchronous verified course mapping/context check, no async work. */
  verifyContext: (cycle: Readonly<CanonicalProjectionCycle>, context: CanonicalCoverageContext, artifact?: Readonly<CanonicalCourseArtifactReference>) => boolean;
}
export class CanonicalCoverageError extends Error {
  constructor(readonly code: "invalid" | "source" | "context" | "capacity" | "stale" | "exists" | "missing" | "completed" | "uncertain") {
    super(`Synthetic canonical coverage: ${code}`); this.name = "CanonicalCoverageError";
  }
}
function fail(code: CanonicalCoverageError["code"]): never { throw new CanonicalCoverageError(code); }
function stable(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return JSON.stringify(value);
  if (!value || typeof value !== "object") return fail("invalid");
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).length !== value.length + 1) fail("invalid");
    return `[${Array.from({length:value.length},(_,i)=>{const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!Object.hasOwn(d,"value"))fail("invalid");return stable(d.value);}).join(",")}]`;
  }
  if (![null,Object.prototype].includes(Object.getPrototypeOf(value))) fail("invalid");
  const keys=Object.keys(value).sort();if(Reflect.ownKeys(value).length!==keys.length)fail("invalid");
  return `{${keys.map(k=>{const d=Object.getOwnPropertyDescriptor(value,k)!;if(!Object.hasOwn(d,"value"))fail("invalid");return `${JSON.stringify(k)}:${stable(d.value)}`;}).join(",")}}`;
}
const same = (a: unknown, b: unknown) => stable(a) === stable(b);
const clone = <T>(value:T):T => JSON.parse(stable(value)) as T;
async function hash(value: unknown): Promise<string> {
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(stable(value)));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
}
const numericId=(id:unknown)=>Number.isSafeInteger(id)&&(id as number)>=990000000&&(id as number)<=990999999;
const syntheticId=(value:unknown)=>typeof value==="string"&&/^(?:dummy-|SYNTHETIC_)[A-Za-z0-9][A-Za-z0-9_.:-]{0,179}$/.test(value);
const digest=(value:unknown)=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);

export class SyntheticCanonicalCoverage {
  private readonly db;
  private readonly store;
  private failed=false;
  private tail:Promise<void>=Promise.resolve();
  private verified?:{header:Header;entries:Map<number,string>;outcomes:Map<number,string>};
  constructor(private readonly storage:DurableSqlStorage, dependencies:StoreDependencies) {
    this.db=createDurableSqlDatabase(storage);this.store=createStore(this.db,dependencies);
  }
  private header():Header|undefined {
    if(!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(HEADER))return undefined;
    const row=this.db.prepare(`SELECT document FROM ${HEADER} WHERE slot=1`).get() as {document:string}|undefined;
    return row?JSON.parse(row.document) as Header:undefined;
  }
  private current(reference:CanonicalCoverageReference):Header {
    const h=this.header();if(!h)fail("missing");
    if(h.version!==1||!same(h.reference,reference))fail("stale");return h;
  }
  private source(cycle:CanonicalProjectionCycle,context:CanonicalCoverageContext,verify:CanonicalCoverageCapture["verifyContext"],artifact?:CanonicalCourseArtifactReference):void {
    const record=this.db.prepare("SELECT document FROM synthetic_canonical_cycle_v1 WHERE slot=1").get() as {document:string}|undefined;
    const source=record?JSON.parse(record.document):null;
    const run=this.db.prepare("SELECT id,status,started_at,finished_at FROM sync_runs ORDER BY id DESC LIMIT 1").get() as {id:number;status:string;started_at:string;finished_at:string|null}|undefined;
    if(!source||source.schemaVersion!==1||source.syntheticOnly!==true||source.status!=="source_complete"||source.phase!=="source_complete"||
       source.cycleId!==cycle.cycleId||source.revision!==cycle.revision||source.runId!==cycle.runId||
       !run||run.id!==cycle.runId||run.status!=="running"||run.finished_at!==null||run.started_at!==source.startedAt||
       !same(source.courses.map((c:{id:number})=>c.id).sort((a:number,b:number)=>a-b),context.observedCourses.map(c=>c.courseId)))fail("source");
    if(artifact&&(Object.keys(artifact).sort().join(",")!=="artifactDigest,artifactId"||!syntheticId(artifact.artifactId)||!digest(artifact.artifactDigest)))fail("invalid");
    if(verify(Object.freeze({...cycle}),clone(context),artifact?Object.freeze(clone(artifact)):undefined)!==true)fail("context");
  }
  private captureRows(context:CanonicalCoverageContext):Omit<CanonicalPlannedOperation,"requestDigest">[] {
    const pending=context.observedCourses.flatMap(c=>this.store.pendingProjectionsForCourse(c.courseId).map(p=>({pending:p,context:c})));
    if(pending.length>CANONICAL_COVERAGE_LIMIT)fail("capacity");
    pending.sort((a,b)=>a.pending.assignment_id-b.pending.assignment_id);
    const ids=new Set<number>();let bytes=0;
    return pending.map(({pending,context})=>{
      if(!numericId(pending.assignment_id)||ids.has(pending.assignment_id))fail("invalid");ids.add(pending.assignment_id);
      if(typeof pending.revision!=="string"||!pending.revision.length||pending.revision.length>180||![0,1].includes(pending.is_new)||![0,1].includes(pending.force_details)||typeof pending.changed_fields!=="string")fail("invalid");
      let fields:unknown;try{fields=JSON.parse(pending.changed_fields);}catch{fail("invalid");}
      if(!Array.isArray(fields)||fields.some(f=>typeof f!=="string"))fail("invalid");
      const row=this.store.getAssignment(pending.assignment_id);
      if(!row||row.canvas_id!==pending.assignment_id||row.course_id!==context.courseId)fail("stale");
      if(typeof row.name!=="string"||!/^(dummy-|SYNTHETIC_)/.test(row.name))fail("invalid");
      const entry=clone({assignmentId:pending.assignment_id,revision:pending.revision,targetId:`SYNTHETIC_assignment_${pending.assignment_id}`,kind:"write" as const,pending,row,context});
      bytes+=new TextEncoder().encode(stable(entry)).byteLength+128;
      if(bytes>CANONICAL_COVERAGE_BYTES)fail("capacity");return entry;
    });
  }
  private async sync():Promise<void>{try{await this.storage.sync();}catch{this.failed=true;fail("uncertain");}}
  /** Captures all pending in observed courses, including older backlog. The cap
   * bounds eligible count and persisted manifest bytes, not SQL scan memory or
   * platform read quotas. Full-scope verification intentionally scans; per-op
   * acknowledgment uses keyed pending/assignment reads. Measure rows read before
   * making any free-tier/zero-cost claim. */
  capture(input:CanonicalCoverageCapture):Promise<CanonicalCoverageReference>{
    const cycle=clone(input.cycle),planRequest=clone(input.planRequest),verify=input.verifyContext;
    const artifact=input.courseArtifactReference?clone(input.courseArtifactReference):undefined;
    const artifactField=artifact?{courseArtifactReference:artifact}:{};
    const work=this.tail.then(async()=>{
      if(this.failed)fail("uncertain");if(this.header())fail("exists");
      if(typeof verify!=="function"||(planRequest.attemptedAssignmentIds??[]).length)fail("invalid");
      const plan=await planCanonicalPendingBatch(this.store,planRequest);
      const context:CanonicalCoverageContext=clone({binding:plan.binding,destinations:plan.destinations,observedCourses:plan.observedCourses});
      this.source(cycle,context,verify,artifact);
      const observations=this.captureRows(context),snapshot=stable(observations);
      const entries=await Promise.all(observations.map(async observation=>({...observation,requestDigest:await hash({binding:context.binding,destinations:context.destinations,observation})})));
      const manifest={cycle,context,...artifactField,entries};
      if(entries.some(entry=>!fitsSqlRow([entry.assignmentId,stable(entry)])))fail("capacity");
      if(new TextEncoder().encode(stable(manifest)).byteLength>CANONICAL_COVERAGE_BYTES)fail("capacity");
      const checksum=await hash(manifest);
      const reference:CanonicalCoverageReference={...cycle,coverageId:`SYNTHETIC_coverage_${checksum}`,checksum,count:entries.length};
      if(!fitsSqlRow([1,stable({version:1,reference,context,...artifactField})]))fail("capacity");
      this.storage.transactionSync(()=>{
        if(this.header())fail("exists");this.source(cycle,context,verify,artifact);
        // A completed cycle may leave empty schemas. Never adopt orphan working
        // rows or treat absent headers as authority to overwrite old evidence.
        for (const table of [HEADER, ENTRIES, OUTCOMES]) {
          if (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
              this.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) fail("exists");
        }
        if(stable(this.captureRows(context))!==snapshot)fail("stale");
        this.db.exec(`CREATE TABLE IF NOT EXISTS ${HEADER}(slot INTEGER PRIMARY KEY CHECK(slot=1),document TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ${ENTRIES}(assignment_id INTEGER PRIMARY KEY,document TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ${OUTCOMES}(assignment_id INTEGER PRIMARY KEY REFERENCES ${ENTRIES}(assignment_id),document TEXT NOT NULL);`);
        this.db.prepare(`INSERT INTO ${HEADER} VALUES(1,?)`).run(stable({version:1,reference,context,...artifactField}));
        for(const entry of entries)this.db.prepare(`INSERT INTO ${ENTRIES} VALUES(?,?)`).run(entry.assignmentId,stable(entry));
      });
      await this.sync();
      this.verified={header:clone({version:1,reference,context,...artifactField}),entries:new Map(entries.map(e=>[e.assignmentId,stable(e)])),outcomes:new Map()};
      return Object.freeze(reference);
    });this.tail=work.then(()=>undefined,()=>undefined);return work;
  }
  private evidence(value:CanonicalCoverageEvidence):CanonicalCoverageEvidence {
    const e=clone(value);
    if(Object.keys(e).sort().join(",")!==["generation","index","planDigest","journalPlanDigest","receiptId","pageId","pushed","requestsUsed"].sort().join(",")||
       !Number.isSafeInteger(e.generation)||e.generation<0||!Number.isSafeInteger(e.index)||e.index<0||e.index>=20||
       !digest(e.planDigest)||!digest(e.journalPlanDigest)||!syntheticId(e.receiptId)||!syntheticId(e.pageId)||typeof e.pushed!=="boolean"||
       !Number.isSafeInteger(e.requestsUsed)||e.requestsUsed<0||e.requestsUsed>50)fail("invalid");return e;
  }
  /** Prevent accidentally nesting a ledger from another database in an ack. */
  assertStorage(storage:DurableSqlStorage):void { if(storage!==this.storage)fail("context"); }
  /** Synchronous full-scope preflight after inspect/capture verified the manifest.
   * New/changed backlog or changed completed rows cannot silently escape coverage. */
  assertPlan(reference:CanonicalCoverageReference,plan:CanonicalPendingPlan,verifyContext:CanonicalCoverageCapture["verifyContext"]):void {
    if(this.failed)fail("uncertain");
    const h=this.current(reference);
    if(!this.verified||!same(this.verified.header,h))fail("stale");
    this.source(reference,h.context,verifyContext,h.courseArtifactReference);
    if(!same(h.context,{binding:plan.binding,destinations:plan.destinations,observedCourses:plan.observedCourses}))fail("context");
    const count=this.db.prepare(`SELECT COUNT(*) AS count FROM ${ENTRIES}`).get() as {count:number};
    if(count.count!==this.verified.entries.size)fail("stale");
    const current=this.captureRows(h.context),currentById=new Map(current.map(e=>[e.assignmentId,e]));
    const rows=this.db.prepare(`SELECT document FROM ${OUTCOMES} ORDER BY assignment_id`).all().map(r=>JSON.parse((r as {document:string}).document) as CanonicalCoverageOutcome);
    for(const outcome of rows){if(this.verified.outcomes.get(outcome.assignmentId)!==stable(outcome))fail("stale");}
    const outcomes=new Map(rows.map(o=>[o.assignmentId,o]));
    if(!same(rows.map(o=>o.assignmentId),plan.attemptedAssignmentIds??[]))fail("stale");
    for(const [id,encoded]of this.verified.entries){
      const expected=JSON.parse(encoded) as CanonicalPlannedOperation;
      const stored=this.db.prepare(`SELECT document FROM ${ENTRIES} WHERE assignment_id=?`).get(id) as {document:string}|undefined;
      if(!stored||!same(JSON.parse(stored.document),expected)||!same(this.store.getAssignment(id)??null,expected.row))fail("stale");
      const outcome=outcomes.get(id),pending=currentById.get(id);
      const {requestDigest:_,...observation}=expected;
      if(outcome?.acknowledged){if(pending)fail("stale");}
      else if(!pending||!same(pending,observation))fail("stale");
      currentById.delete(id);
    }
    if(currentById.size)fail("stale");
    for(const operation of plan.operations){if(outcomes.has(operation.assignmentId)||this.verified.entries.get(operation.assignmentId)!==stable(operation))fail("stale");}
  }
  /** Trusted integration ONLY: nests in the same-storage helper outcome/ack
   * transaction. Caller MUST await outer storage.sync before returning receipt.
   * The supplied result must already be provider-verified with no unresolved
   * transport. This records evidence; it does not authenticate provider results,
   * admit execution, authorize replay, or claim journal receipt durability. */
  stageVerifiedOutcome(reference:CanonicalCoverageReference,operation:CanonicalPlannedOperation,evidence:CanonicalCoverageEvidence,
    verifyContext:CanonicalCoverageCapture["verifyContext"]):CanonicalCoverageOutcome {
    if(this.failed)fail("uncertain");
    const ref=clone(reference),op=clone(operation),proof=this.evidence(evidence);
    return this.storage.transactionSync(()=>{
      const h=this.current(ref);this.source(ref,h.context,verifyContext,h.courseArtifactReference);
      if(!this.verified||!same(this.verified.header,h)||this.verified.entries.get(op.assignmentId)!==stable(op))fail("stale");
      const record=this.db.prepare(`SELECT document FROM ${ENTRIES} WHERE assignment_id=?`).get(op.assignmentId) as {document:string}|undefined;
      if(!record||!same(JSON.parse(record.document),op))fail("stale");
      if(this.db.prepare(`SELECT assignment_id FROM ${OUTCOMES} WHERE assignment_id=?`).get(op.assignmentId))fail("completed");
      const pending=this.db.prepare("SELECT * FROM pending_assignment_projections WHERE assignment_id=?").get(op.assignmentId) as PendingProjection|undefined;
      const row=this.store.getAssignment(op.assignmentId);
      if(!pending||!row||!same(pending,op.pending)||!same(row,op.row))fail("stale");
      if(proof.pushed&&this.db.prepare("DELETE FROM pending_assignment_projections WHERE assignment_id=?").run(op.assignmentId).changes!==1)fail("stale");
      const outcome:CanonicalCoverageOutcome={...proof,coverageId:ref.coverageId,checksum:ref.checksum,cycleId:ref.cycleId,cycleRevision:ref.revision,runId:ref.runId,
        assignmentId:op.assignmentId,revision:op.revision,requestDigest:op.requestDigest,acknowledged:proof.pushed};
      this.db.prepare(`INSERT INTO ${OUTCOMES} VALUES(?,?)`).run(op.assignmentId,stable(outcome));
      // Staged proof is retained locally for exact final readback. If an outer
      // transaction rolls back, no DB row/attempt exists and a later explicit
      // stage replaces this uncommitted candidate; it grants no replay authority.
      this.verified.outcomes.set(op.assignmentId,stable(outcome));
      return outcome;
    });
  }
  /** Standalone durable wrapper. Integration should use the staged method inside
   * its larger acknowledgment transaction, not split these commits apart. */
  async commitVerifiedOutcome(reference:CanonicalCoverageReference,operation:CanonicalPlannedOperation,evidence:CanonicalCoverageEvidence,
    verifyContext:CanonicalCoverageCapture["verifyContext"]):Promise<CanonicalCoverageOutcome>{
    const ref=clone(reference),op=clone(operation),proof=clone(evidence);
    const work=this.tail.then(async()=>{
      const result=this.stageVerifiedOutcome(ref,op,proof,verifyContext);await this.sync();return result;
    });
    this.tail=work.then(()=>undefined,()=>undefined);return work;
  }
  /** Verify manifest checksum and immutable per-ID outcomes. This is coverage
   * evidence, NOT a full-cycle completion or successful-watermark verifier. */
  async inspect(reference:CanonicalCoverageReference):Promise<CanonicalCoverageSnapshot>{
    await this.tail;const h=this.current(clone(reference));
    const entries=this.db.prepare(`SELECT document FROM ${ENTRIES} ORDER BY assignment_id`).all().map(r=>JSON.parse((r as {document:string}).document) as CanonicalPlannedOperation);
    const outcomes=this.db.prepare(`SELECT document FROM ${OUTCOMES} ORDER BY assignment_id`).all().map(r=>JSON.parse((r as {document:string}).document) as CanonicalCoverageOutcome);
    const cycle={cycleId:h.reference.cycleId,revision:h.reference.revision,runId:h.reference.runId};
    if(entries.length!==h.reference.count||await hash({cycle,context:h.context,...(h.courseArtifactReference?{courseArtifactReference:h.courseArtifactReference}:{}),entries})!==h.reference.checksum)fail("stale");
    if(!same(this.current(reference),h))fail("stale");
    const currentEntries=this.db.prepare(`SELECT document FROM ${ENTRIES} ORDER BY assignment_id`).all().map(r=>JSON.parse((r as {document:string}).document));
    const currentOutcomes=this.db.prepare(`SELECT document FROM ${OUTCOMES} ORDER BY assignment_id`).all().map(r=>JSON.parse((r as {document:string}).document));
    if(!same(currentEntries,entries)||!same(currentOutcomes,outcomes))fail("stale");
    if(outcomes.length>entries.length||new Set(outcomes.map(o=>o.assignmentId)).size!==outcomes.length)fail("stale");
    for(const outcome of outcomes){
      const {coverageId,checksum,cycleId,cycleRevision,runId,assignmentId,revision,requestDigest,acknowledged,...proof}=outcome;
      this.evidence(proof);
      if(typeof acknowledged!=="boolean")fail("invalid");
      const op=entries.find(e=>e.assignmentId===outcome.assignmentId);
      if(!op||outcome.coverageId!==reference.coverageId||outcome.checksum!==reference.checksum||outcome.cycleId!==reference.cycleId||outcome.cycleRevision!==reference.revision||outcome.runId!==reference.runId||
         outcome.revision!==op.revision||outcome.requestDigest!==op.requestDigest||outcome.acknowledged!==outcome.pushed)fail("stale");
    }
    this.verified={header:clone(h),entries:new Map(entries.map(e=>[e.assignmentId,stable(e)])),outcomes:new Map(outcomes.map(o=>[o.assignmentId,stable(o)]))};
    return clone({...h,entries,outcomes});
  }
}
