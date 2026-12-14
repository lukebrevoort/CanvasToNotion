import { assertRuntimeProfile, type RuntimeProfile } from './runtime-profile.js';
import { assertRuntimeNamespace } from './runtime-namespace.js';
import type { DurableSqlStorage } from './sqlite-storage.js';

// User-approved configured idle cadence; synthetic fixtures retain their policy.
export const CONFIGURED_POST_COMPLETION_IDLE_MS = 120 * 60_000;

export const DUMMY_STAGES = ['source', 'course', 'coverage', 'assignment', 'finalization', 'next-cycle'] as const;
export type DummyStage = typeof DUMMY_STAGES[number];
export interface DummyWake {
  mode: 'synthetic-only' | 'configured';
  profileFingerprint?: string;
  revision: number;
  cycle: number;
  stage: DummyStage;
  dueAt: number;
  phase: 'ready' | 'running';
}
export interface DummyStageOwner {
  /** Must read exact durable component evidence. A boolean fixture is not provider proof. */
  verify(wake: Readonly<DummyWake>): Promise<void>;
  /** Exactly one bounded step, awaiting all work; never spawn detached operations. */
  step(wake: Readonly<DummyWake>): Promise<{ complete: boolean }>;
  now(): number;
}
const validInteger = (x: number) => Number.isSafeInteger(x) && x >= 0 && x < Number.MAX_SAFE_INTEGER;
function validate(w: DummyWake, profile?: RuntimeProfile): void {
  if ((profile ? w.mode !== 'configured' || w.profileFingerprint !== profile.fingerprint : w.mode !== 'synthetic-only' || w.profileFingerprint !== undefined) || !validInteger(w.revision) || !validInteger(w.cycle) ||
      !validInteger(w.dueAt) || !DUMMY_STAGES.includes(w.stage) || !['ready', 'running'].includes(w.phase)) {
    throw Error('Invalid synthetic wake');
  }
}
/** Local experimental admission envelope, NOT a canonical pipeline or provider verifier.
 * The owner must serialize every component writer through this boundary. No reset,
 * lease expiry, timeout takeover or exception-driven replay exists. Durable running
 * blocks restart after any interrupted step, even a read-only one.
 */
class WakeDriverKernel {
  private failed = false;
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly storage: DurableSqlStorage, private readonly profile?: RuntimeProfile) {}
  private get table() { return this.profile ? "configured_wake_v1" : "dummy_wake_v1"; }
  private transaction<T>(body: () => T): Promise<T> {
    const pending = this.tail.then(async () => {
      if (this.failed) throw Error('Synthetic wake durability uncertain');
      const result = this.storage.transactionSync(() => {
        assertRuntimeNamespace(this.storage, Boolean(this.profile));
        this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${this.table} (slot INTEGER PRIMARY KEY CHECK(slot=1), document TEXT NOT NULL)`);
        return body();
      });
      try { await this.storage.sync(); } catch { this.failed = true; throw Error('Synthetic wake durability uncertain'); }
      return result;
    });
    this.tail = pending.then(() => undefined, () => undefined);
    return pending;
  }
  private read(): DummyWake | null {
    const row = this.storage.sql.exec<{ document: string }>(`SELECT document FROM ${this.table} WHERE slot=1`).toArray()[0];
    if (!row) return null;
    const wake = JSON.parse(row.document) as DummyWake; validate(wake, this.profile); return wake;
  }
  private write(wake: DummyWake): void {
    validate(wake, this.profile);
    this.storage.sql.exec(`INSERT INTO ${this.table}(slot,document) VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document`, JSON.stringify(wake));
  }
  inspect(): Promise<DummyWake | null> { return this.transaction(() => this.read()); }
  /** Inspect existing evidence without schema creation or durability writes. */
  inspectReadOnly(): Promise<DummyWake | null> {
    const pending = this.tail.then(() => {
      if (this.failed) throw Error('Wake durability uncertain');
      return this.storage.transactionSync(() => {
        assertRuntimeNamespace(this.storage, Boolean(this.profile));
        return this.read();
      });
    });
    this.tail = pending.then(() => undefined, () => undefined);
    return pending;
  }
  /** Trusted local fixture initialization only. Never expose through fetch or RPC. */
  initialize(now: number): Promise<DummyWake> {
    return this.transaction(() => {
      if (this.read()) throw Error('Synthetic wake already initialized');
      const wake: DummyWake = { mode: this.profile ? 'configured' : 'synthetic-only', ...(this.profile ? {profileFingerprint:this.profile.fingerprint} : {}), revision: 0, cycle: 0, stage: 'source', dueAt: now, phase: 'ready' };
      this.write(wake); return wake;
    });
  }
  async wake(expectedRevision: number, now: number, owner: DummyStageOwner): Promise<'ignored' | 'advanced'> {
    if (!validInteger(expectedRevision) || !validInteger(now)) throw Error('Invalid wake delivery');
    const claim = await this.transaction(() => {
      const current = this.read();
      if (!current || current.phase !== 'ready' || current.revision !== expectedRevision || now < current.dueAt) return null;
      const claimed: DummyWake = { ...current, phase: 'running' };
      this.write(claimed); return claimed;
    });
    if (!claim) return 'ignored';
    // Copies keep callback mutation from altering the persisted claim or its identity.
    await owner.verify(Object.freeze({ ...claim }));
    const result = await owner.step(Object.freeze({ ...claim }));
    if (typeof result.complete !== 'boolean') throw Error('Invalid synthetic step result');
    const complete = result.complete;
    await owner.verify(Object.freeze({ ...claim }));
    const completedAt = owner.now();
    if (!validInteger(completedAt) || completedAt < now) throw Error('Invalid completion time');
    await this.transaction(() => {
      if (JSON.stringify(this.read()) !== JSON.stringify(claim)) throw Error('Synthetic wake claim changed');
      const end = complete && claim.stage === 'next-cycle';
      // Configured Notion effects reserve their whole <=50-request budget. A full
      // minute after completion separates effects even across restarts; no catch-up.
      const next: DummyWake = { ...claim, phase: 'ready', revision: claim.revision + 1,
        stage: complete ? DUMMY_STAGES[(DUMMY_STAGES.indexOf(claim.stage) + 1) % DUMMY_STAGES.length]! : claim.stage,
        cycle: claim.cycle + (end ? 1 : 0), dueAt: completedAt + (complete && claim.stage === 'finalization' ? (this.profile ? CONFIGURED_POST_COMPLETION_IDLE_MS : 15 * 60_000) : this.profile && (claim.stage === 'course' || claim.stage === 'assignment') ? 60_000 : 5_000) };
      this.write(next);
    });
    return 'advanced';
  }
}

export class DummyWakeDriver extends WakeDriverKernel {
  constructor(storage: DurableSqlStorage) { super(storage); }
}
export class ConfiguredWakeDriver extends WakeDriverKernel {
  constructor(storage: DurableSqlStorage, profile: RuntimeProfile) { assertRuntimeProfile(profile); super(storage,profile); }
}
export interface ConfiguredAlarmPort { setAlarm(timestamp:number):Promise<void> }
/** Internal alarm delivery. The owner must exclusively serialize all runner work.
 * Arm a durable watchdog BEFORE any step, leaving it in place if successor re-arm
 * fails after the ready checkpoint. A future delivery rechecks exact current
 * evidence; running/uncertain work never expires and is never replayed.
 * This repairs commit-to-arm crash gaps, not an unresolved step or old writer. */
export async function deliverConfiguredAlarm(driver:ConfiguredWakeDriver,alarm:ConfiguredAlarmPort,owner:DummyStageOwner):Promise<'idle'|'blocked'|'early'|'advanced'> {
  const wake=await driver.inspect();if(!wake)return 'idle';
  if(wake.mode!=='configured'||wake.phase!=='ready')return 'blocked';
  const now=owner.now();if(!validInteger(now))throw Error('Invalid alarm clock');
  if(now<wake.dueAt){await alarm.setAlarm(wake.dueAt);return 'early';}
  const watchdog=now+30000;if(!validInteger(watchdog))throw Error('Invalid alarm deadline');
  await alarm.setAlarm(watchdog);
  const result=await driver.wake(wake.revision,now,owner);
  const next=await driver.inspect();
  if(next?.phase==='ready')await alarm.setAlarm(next.dueAt);
  return result==='advanced'?'advanced':'blocked';
}
