/** Dummy-only bounded stage evidence. No dispatch, scheduling, retry, recovery,
 * readiness or replay authority. Counts after interruption are honest bounds. */
import { SyntheticTransportError } from "./transport.js";
import { AuthStateError } from "./auth-state.js";
import { CompactAuthError } from "./compact-auth.js";
import { CompactJournalError } from "./compact-journal.js";
import { CompactCoordinatorError } from "./compact-coordinator.js";
import { CanonicalCycleError } from "./canonical-cycle.js";
import { CanonicalCoverageError } from "./canonical-coverage.js";
import { CanonicalProjectionError } from "./canonical-project.js";
import { CanonicalPlanError } from "./canonical-plan.js";
import { CanonicalFinalizationError } from "./canonical-finalize.js";
import { CanvasPageError } from "./canvas-pages.js";
import { CanvasStorageError } from "./canvas-storage.js";
import type { DurableSqlStorage } from "./sqlite-storage.js";

const TABLE = "synthetic_runner_diagnostics_v1";
const MAX_BYTES = 2048;
const components = ["source", "course", "coverage", "assignment", "finalizer"] as const;
const phases = ["admitted", "acknowledged", "batch_terminal", "cycle_terminal", "unresolved"] as const;
const failureComponents = [...components, "auth", "transport", "journal", "storage", "internal"] as const;
const failureCodes = ["invalid", "busy", "budget", "uncertain", "timeout", "aborted", "redirect", "response", "body_limit", "transport", "expired", "conflict", "stale", "context", "receipt", "capacity", "storage_unknown", "internal_unknown", "mismatch", "version", "binding", "generation", "inactive", "incomplete", "not_ready", "exists", "blocked", "read", "source", "missing", "completed", "scope", "unissued", "coverage", "course", "projection", "journal", "coordinator", "storage", "state", "cycle", "not-pristine", "uninitialized", "complete"] as const;
export interface DiagnosticFailure {
  component: typeof failureComponents[number]; code: typeof failureCodes[number];
  httpStatusClass: 1 | 2 | 3 | 4 | 5 | null;
}
export interface DiagnosticCheckpoint {
  runId: number; sourceRevision: number; generation: number;
  component: typeof components[number]; phase: typeof phases[number];
  operationIndex: number | null; operationsPlanned: number;
  /** Settled dispatched HTTP requests in this cycle (including failed requests),
   * not an arbitrary-crash exact count or proof of provider-side completion. */
  requestsKnown: number;
  /** Additional dispatches admitted but not yet durably accounted for. */
  requestsReserved: number;
  projected: number; deferred: number; elapsedMs: number;
  failure: DiagnosticFailure | null;
}
export interface DiagnosticRecord extends DiagnosticCheckpoint { version: 1; sequence: number }
export interface DiagnosticSnapshot {
  current: DiagnosticRecord | null; previousTerminal: DiagnosticRecord | null;
  requestRange: { minimum: number; maximum: number; exact: boolean } | null;
}
export class RunnerDiagnosticError extends Error {
  constructor(readonly code: "invalid" | "stale" | "blocked" | "terminal" | "uncertain") {
    super(`Synthetic runner diagnostics: ${code}`); this.name = "RunnerDiagnosticError";
  }
}
function fail(code: RunnerDiagnosticError["code"]): never { throw new RunnerDiagnosticError(code); }
function object(input: unknown, keys: string[]): Record<string, unknown> {
  try {
    if (!input || typeof input !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) fail("invalid");
    const descriptors = Object.getOwnPropertyDescriptors(input);
    if (Reflect.ownKeys(input).length !== keys.length || keys.some(k => !descriptors[k]?.enumerable || !Object.hasOwn(descriptors[k]!, "value"))) fail("invalid");
    // Read only validated data descriptors: getters and toJSON never execute.
    return Object.fromEntries(keys.map(k => [k, descriptors[k]!.value]));
  } catch { return fail("invalid"); }
}
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) fail("invalid");
  return value;
}
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) fail("invalid"); return value as T;
}
/** Accept a structured allowlisted code, NEVER an Error/message/cause object. */
export function sanitizedDiagnosticFailure(input: unknown): DiagnosticFailure {
  const f = object(input, ["component", "code", "httpStatusClass"]);
  return { component: oneOf(f.component, failureComponents), code: oneOf(f.code, failureCodes),
    httpStatusClass: f.httpStatusClass === null ? null : integer(f.httpStatusClass, 1, 5) as 1 | 2 | 3 | 4 | 5 };
}
export function sanitizedDiagnosticCheckpoint(input: unknown): DiagnosticCheckpoint {
  const c = object(input, ["runId", "sourceRevision", "generation", "component", "phase", "operationIndex", "operationsPlanned", "requestsKnown", "requestsReserved", "projected", "deferred", "elapsedMs", "failure"]);
  const result: DiagnosticCheckpoint = {
    runId: integer(c.runId, 1), sourceRevision: integer(c.sourceRevision), generation: integer(c.generation),
    component: oneOf(c.component, components), phase: oneOf(c.phase, phases),
    operationsPlanned: integer(c.operationsPlanned, 0, 20), operationIndex: c.operationIndex === null ? null : integer(c.operationIndex, 0, 19),
    requestsKnown: integer(c.requestsKnown), requestsReserved: integer(c.requestsReserved, 0, 50),
    projected: integer(c.projected, 0, 1000), deferred: integer(c.deferred, 0, 1000), elapsedMs: integer(c.elapsedMs),
    failure: c.failure === null ? null : sanitizedDiagnosticFailure(c.failure),
  };
  if (result.operationIndex !== null && result.operationIndex >= result.operationsPlanned ||
      !Number.isSafeInteger(result.requestsKnown + result.requestsReserved) || result.projected + result.deferred > 1000 ||
      ["acknowledged", "batch_terminal", "cycle_terminal"].includes(result.phase) && result.requestsReserved !== 0 ||
      result.phase === "cycle_terminal" && result.component !== "finalizer" ||
      (result.phase === "unresolved") !== Boolean(result.failure)) fail("invalid");
  return result;
}
function checkedRecord(input: unknown): DiagnosticRecord {
  const all = object(input, ["version", "sequence", "runId", "sourceRevision", "generation", "component", "phase", "operationIndex", "operationsPlanned", "requestsKnown", "requestsReserved", "projected", "deferred", "elapsedMs", "failure"]);
  if (all.version !== 1) fail("invalid");
  const { version: _, sequence, ...checkpoint } = all;
  return { version: 1, sequence: integer(sequence, 1), ...sanitizedDiagnosticCheckpoint(checkpoint) };
}

/** Capture at the innermost typed catch, before a coordinator wraps the error
 * as uncertain. Unknown values become a fixed fallback; never read name,
 * message, stack, cause or accessor properties. The first capture wins. */
export class FailureLatch {
  private first: DiagnosticFailure | null = null;
  capture(error: unknown): DiagnosticFailure {
    if (this.first) return { ...this.first };
    let value: DiagnosticFailure = { component: "internal", code: "internal_unknown", httpStatusClass: null };
    try {
      const types: readonly [Function, DiagnosticFailure["component"]][] = [
        [SyntheticTransportError, "transport"], [AuthStateError, "auth"], [CompactAuthError, "auth"],
        [CompactJournalError, "journal"], [CompactCoordinatorError, "journal"],
        [CanonicalCycleError, "source"], [CanvasPageError, "source"], [CanvasStorageError, "storage"],
        [CanonicalCoverageError, "coverage"], [CanonicalProjectionError, "assignment"],
        [CanonicalPlanError, "assignment"], [CanonicalFinalizationError, "finalizer"],
      ];
      const match = types.find(([type]) => error instanceof type);
      if (match) {
        const code = Object.getOwnPropertyDescriptor(error, "code");
        const status = Object.getOwnPropertyDescriptor(error, "status");
        if (code && Object.hasOwn(code, "value") && typeof code.value === "string" && failureCodes.includes(code.value as DiagnosticFailure["code"])) {
          const n = status && Object.hasOwn(status, "value") ? status.value : null;
          value = { component: match[1], code: code.value as DiagnosticFailure["code"],
            httpStatusClass: match[1] === "transport" && typeof n === "number" && Number.isInteger(n) && n >= 100 && n <= 599 ? Math.floor(n / 100) as 1 | 2 | 3 | 4 | 5 : null };
        }
      }
    } catch { /* Hostile proxies or descriptors cannot escape into diagnostics. */ }
    this.first = value;
    return { ...value };
  }
  inspect(): DiagnosticFailure | null { return this.first ? { ...this.first } : null; }
}

export class SyntheticRunnerDiagnostics {
  private failed = false;
  private staging = false;
  private syncing = false;
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly storage: DurableSqlStorage, options: { syntheticOnly: true }) {
    const checked = object(options, ["syntheticOnly"]); if (checked.syntheticOnly !== true) fail("invalid");
  }
  assertStorage(storage: DurableSqlStorage): void { if (storage !== this.storage) fail("invalid"); }
  private read(slot: "current" | "previous"): DiagnosticRecord | null {
    if (!this.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?", TABLE).toArray().length) return null;
    const rows = this.storage.sql.exec<{ document: string }>(`SELECT document FROM ${TABLE} WHERE slot=?`, slot).toArray();
    if (rows.length > 1) fail("invalid");
    if (!rows.length) return null;
    if (new TextEncoder().encode(rows[0]!.document).byteLength > MAX_BYTES) fail("invalid");
    let parsed: unknown;
    try { parsed = JSON.parse(rows[0]!.document); } catch { return fail("invalid"); }
    const result = checkedRecord(parsed);
    if (slot === "previous" && result.phase !== "cycle_terminal") fail("invalid");
    return result;
  }
  private put(slot: "current" | "previous", value: DiagnosticRecord): void {
    const document = JSON.stringify(checkedRecord(value));
    if (new TextEncoder().encode(document).byteLength > MAX_BYTES) fail("invalid");
    this.storage.sql.exec(`INSERT INTO ${TABLE}(slot,document) VALUES(?,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document`, slot, document).toArray();
  }
  /** Synchronous same-storage checkpoint ONLY. Nest in authoritative admission,
   * acknowledgment or terminal transaction, then await OUTER storage.sync before
   * dispatch/readiness. Returning does not prove that durability was acknowledged.
   * verifyTerminal must check actual protocol evidence, not these diagnostic fields.
   * No per-request calls: update at existing durable runner boundaries only. */
  stage(expectedSequence: number, input: unknown, verifyTerminal?: (terminal: Readonly<DiagnosticRecord>) => boolean): DiagnosticRecord {
    if (this.failed) fail("uncertain");
    if (this.staging || this.syncing) fail("blocked");
    const expected = integer(expectedSequence), next = sanitizedDiagnosticCheckpoint(input);
    this.staging = true;
    try { return this.storage.transactionSync(() => {
      const current = this.read("current");
      if ((current?.sequence ?? 0) !== expected || expected === Number.MAX_SAFE_INTEGER) fail("stale");
      if (current) {
        if (current.phase === "unresolved") fail("blocked");
        if (next.runId !== current.runId) {
          if (next.runId <= current.runId || current.phase !== "cycle_terminal" || typeof verifyTerminal !== "function" ||
              verifyTerminal(Object.freeze(structuredClone(current))) !== true || next.phase !== "admitted") fail("terminal");
          this.put("previous", current);
        } else {
          if (current.phase === "cycle_terminal" || next.generation < current.generation || next.sourceRevision < current.sourceRevision ||
              components.indexOf(next.component) < components.indexOf(current.component) || next.requestsKnown < current.requestsKnown ||
              next.projected < current.projected || next.deferred < current.deferred || next.elapsedMs < current.elapsedMs) fail("stale");
          if (next.generation === current.generation && next.component === current.component &&
              current.operationIndex !== null && (next.operationIndex === null || next.operationIndex < current.operationIndex ||
              next.operationIndex === current.operationIndex && current.phase !== "admitted" && next.phase === "admitted")) fail("stale");
          if (next.requestsKnown > current.requestsKnown + current.requestsReserved) fail("invalid");
        }
      } else if (next.phase !== "admitted") fail("invalid");
      const value: DiagnosticRecord = { version: 1, sequence: expected + 1, ...next };
      if (next.phase === "cycle_terminal" && (typeof verifyTerminal !== "function" || verifyTerminal(Object.freeze(structuredClone(value))) !== true)) fail("terminal");
      this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${TABLE}(slot TEXT PRIMARY KEY CHECK(slot IN ('current','previous')),document TEXT NOT NULL)`).toArray();
      this.put("current", value); return structuredClone(value);
    }); } finally { this.staging = false; }
  }
  /** Optional standalone wrapper, serialized through sync acknowledgment. Runner
   * integration uses stage inside its larger transaction instead. Sync failure
   * poisons this instance; stored evidence may exist and never grants replay. */
  commit(expectedSequence: number, input: unknown, verifyTerminal?: (terminal: Readonly<DiagnosticRecord>) => boolean): Promise<DiagnosticRecord> {
    const next = sanitizedDiagnosticCheckpoint(input);
    const work = this.tail.then(async () => {
      const value = this.stage(expectedSequence, next, verifyTerminal);
      this.syncing = true;
      try { await this.storage.sync(); } catch { this.failed = true; fail("uncertain"); }
      finally { this.syncing = false; }
      return value;
    });
    this.tail = work.then(() => undefined, () => undefined); return work;
  }
  /** Forensic read only, including after ambiguity. Does not clear uncertainty,
   * confirm cancellation, authorize execution, or claim terminal protocol success. */
  inspect(): DiagnosticSnapshot {
    const current = this.read("current"), previousTerminal = this.read("previous");
    return { current, previousTerminal, requestRange: current ? { minimum: current.requestsKnown,
      maximum: current.requestsKnown + current.requestsReserved, exact: current.requestsReserved === 0 } : null };
  }
}
