import { fitsSqlRow } from './sql-row-limit.js';
/** Exact, bounded canonical-state interchange. No filesystem, network, credentials,
 * observation/upsert calls, schema creation, activation or overwrite capability.
 * A caller must obtain approval before exporting/transmitting real user data.
 * Import requires an already-created EMPTY canonical schema and leaves execution
 * gated; destination readback and old-writer containment are separate gates. */
import type { StoreSqlPort } from '../store/core.js';
import { assertRuntimeProfile, type RuntimeProfile } from './runtime-profile.js';
import type { DurableSqlStorage } from './sqlite-storage.js';
import { createDurableSqlDatabase } from './canonical-sql.js';

const columns = {
  meta: ['key','value'],
  sync_runs: ['id','started_at','finished_at','status','courses_seen','assignments_seen','changes_pushed','error'],
  courses: ['canvas_id','name','course_code','term_id','workflow_state','start_at','end_at','first_seen_at','last_seen_at','active'],
  assignments: ['canvas_id','course_id','name','due_at','calendar_due_at','unlock_at','lock_at','points_possible','description_html','submission_types','group_id','group_name','group_weight','is_quiz','position','updated_at','first_seen_at','last_seen_at','sub_workflow_state','sub_score','sub_grade','sub_submitted_at','sub_graded_at','sub_attempts','sub_late','sub_excused','sub_missing'],
  snapshots: ['id','assignment_id','captured_at','changed_fields','data'],
  pending_assignment_projections: ['assignment_id','revision','is_new','changed_fields','force_details'],
} as const;
const names = Object.keys(columns) as (keyof typeof columns)[];
type Value = string | number | null;
type Table = { name: keyof typeof columns; rows: Value[][] };
type TransferVersion = 1 | 2;
const tableColumns=(name:keyof typeof columns,version:TransferVersion):readonly string[]=>name==='assignments'&&version===2?[...columns.assignments,'pruned_at']:columns[name];
interface Document { schemaVersion: TransferVersion; profileFingerprint: string; tables: Table[]; sequences: { name: 'sync_runs' | 'snapshots'; seq: number }[] }
const MAX_BYTES = 8 * 1024 * 1024, MAX_ROWS = 20000;
const fail = (): never => { throw Error('Canonical transfer refused'); };
const scalar = (x: unknown): x is Value => x === null || typeof x === 'string' || typeof x === 'number' && Number.isFinite(x) && (!Number.isInteger(x) || Number.isSafeInteger(x));
const keys = (x: unknown, allowed: string[]): boolean => !!x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === allowed.length && allowed.every(k => Object.hasOwn(x, k));
const positive = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
export async function canonicalTransferDigest(document: string): Promise<string> {
  if (typeof document !== 'string' || new TextEncoder().encode(document).length > MAX_BYTES) fail();
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(document));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}
function validate(document: unknown, fingerprint: string): Document {
  if (!keys(document, ['schemaVersion','profileFingerprint','tables','sequences'])) fail();
  const d = document as Document;
  if (![1,2].includes(d.schemaVersion) || d.profileFingerprint !== fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint) || !Array.isArray(d.tables) || d.tables.length !== names.length || !Array.isArray(d.sequences) || d.sequences.length !== 2) fail();
  let count = 0;
  d.tables.forEach((table, index) => {
    if (!keys(table, ['name','rows']) || table.name !== names[index] || !Array.isArray(table.rows)) fail();
    const ids = new Set<Value>();
    for (const row of table.rows) {
      if (++count > MAX_ROWS || !Array.isArray(row) || row.length !== tableColumns(table.name,d.schemaVersion).length || !row.every(scalar) || !fitsSqlRow(row) || ids.has(row[0]!)) fail();
      if(table.name==='assignments'&&d.schemaVersion===2&&row.at(-1)!==null&&typeof row.at(-1)!=='string')fail();
      if (table.name === 'meta' ? typeof row[0] !== 'string' : !positive(row[0])) fail();
      ids.add(row[0]!);
    }
  });
  for (const [i, name] of (['sync_runs','snapshots'] as const).entries()) {
    const s = d.sequences[i];
    if (!keys(s, ['name','seq']) || s!.name !== name || !Number.isSafeInteger(s!.seq) || s!.seq < 0) fail();
    const max = Math.max(0, ...d.tables.find(t => t.name === name)!.rows.map(r => r[0] as number));
    if (s!.seq < max) fail();
  }
  const courses = new Set(d.tables.find(t => t.name === 'courses')!.rows.map(r => r[0]));
  const assignments = new Set(d.tables.find(t => t.name === 'assignments')!.rows.map(r => r[0]));
  if (d.tables.find(t => t.name === 'assignments')!.rows.some(r => !courses.has(r[1])) ||
      d.tables.find(t => t.name === 'snapshots')!.rows.some(r => !assignments.has(r[1])) ||
      d.tables.find(t => t.name === 'pending_assignment_projections')!.rows.some(r => !assignments.has(r[0]))) fail();
  return d;
}
function schema(db: StoreSqlPort): TransferVersion {
  const assignmentSchema = db.pragma('table_info(assignments)') as {name:string;type:string;notnull:number;dflt_value:unknown}[];
  const marker=assignmentSchema.find(c=>c.name==='pruned_at');
  if(marker&&(marker.type.toUpperCase()!=='TEXT'||marker.notnull!==0||marker.dflt_value!==null))fail();
  const version:TransferVersion=marker?2:1;
  for (const name of names) {
    const actual = db.pragma(`table_info(${name})`) as { name: string }[];
    const expected=tableColumns(name,version);
    // Column physical order may differ after historical additive migrations.
    if (actual.length !== expected.length || expected.some(c => !actual.some(a => a.name === c))) fail();
  }
  return version;
}
/** Preclaim structural validation also selects the exact empty target schema. */
export function canonicalTransferVersion(document:string,profile:RuntimeProfile):TransferVersion {
  assertRuntimeProfile(profile);
  if(typeof document!=='string'||new TextEncoder().encode(document).length>MAX_BYTES)fail();
  const parsed=validate(JSON.parse(document),profile.fingerprint);
  if(JSON.stringify(parsed)!==document)fail();
  return parsed.schemaVersion;
}
function snapshot(db: StoreSqlPort, profile: RuntimeProfile): Document {
  const version=schema(db);
  // Refuse oversized history before materializing rows or serializing strings.
  // Six bytes per UTF-8 byte bounds JSON escaping; numbers reserve 32 bytes.
  // This intentionally conservative estimate can reject some documents below
  // MAX_BYTES. It bounds memory, not SQLite scan CPU or billed row reads.
  let rowCount = 0, encodedUpperBound = 4096;
  for (const name of names) {
    const count = (db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n;
    if (!Number.isSafeInteger(count) || count < 0 || (rowCount += count) > MAX_ROWS) fail();
    const cols=tableColumns(name,version);
    const unsupported = cols.map(c => `typeof(${c}) NOT IN ('text','null','integer','real')`).join(' OR ');
    if (db.prepare(`SELECT 1 AS invalid FROM ${name} WHERE ${unsupported} LIMIT 1`).get()) fail();
    const size = cols.map(c => `CASE typeof(${c}) WHEN 'text' THEN length(CAST(${c} AS BLOB))*6+2 WHEN 'null' THEN 4 ELSE 32 END`).join('+');
    const bytes = (db.prepare(`SELECT COALESCE(SUM(${size}),0) AS n FROM ${name}`).get() as { n: number }).n;
    encodedUpperBound += bytes + count * (cols.length + 3);
    if (!Number.isSafeInteger(encodedUpperBound) || encodedUpperBound > MAX_BYTES) fail();
  }
  const tables: Table[] = names.map(name => ({ name, rows: db.prepare(`SELECT ${tableColumns(name,version).join(',')} FROM ${name} ORDER BY ${columns[name][0]}`).all().map(raw => {
    const row = raw as Record<string, Value>; return tableColumns(name,version).map(c => row[c]!);
  }) }));
  const sequences = (['sync_runs','snapshots'] as const).map(name => {
    const rows = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').all(name) as { seq: number }[];
    if (rows.length > 1) fail();
    return { name, seq: rows[0]?.seq ?? 0 };
  });
  return validate({ schemaVersion: version, profileFingerprint: profile.fingerprint, tables, sequences }, profile.fingerprint);
}
export async function exportCanonicalState(db: StoreSqlPort, profile: RuntimeProfile): Promise<{ document: string; digest: string; counts: Record<string, number> }> {
  assertRuntimeProfile(profile);
  const document = JSON.stringify(db.transaction(() => snapshot(db, profile))());
  const digest = await canonicalTransferDigest(document);
  const parsed = JSON.parse(document) as Document;
  return { document, digest, counts: Object.fromEntries(parsed.tables.map(t => [t.name, t.rows.length])) };
}
export interface CanonicalImportReceipt { schemaVersion: 1; profileFingerprint: string; digest: string; counts: Record<string, number>; status: 'imported-unverified' }
/** Internal initialization port. Never expose this as a public HTTP/RPC route.
 * One transaction preserves exact row contents, history, pending IDs and sequence
 * high-water marks. Failed durability poisons this instance; callers must inspect
 * evidence, never assume failure means rollback or reset the namespace. */
export class CanonicalStateImporter {
  private failed = false;
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly storage: DurableSqlStorage, private readonly profile: RuntimeProfile) { assertRuntimeProfile(profile); }
  async import(document: string, expectedDigest: string): Promise<CanonicalImportReceipt> {
    const pending = this.tail.then(async () => {
      if (this.failed || !/^[a-f0-9]{64}$/.test(expectedDigest)) fail();
      assertRuntimeProfile(this.profile);
      if (await canonicalTransferDigest(document) !== expectedDigest) fail();
      let parsed: Document;
      try { parsed = validate(JSON.parse(document), this.profile.fingerprint); } catch { return fail(); }
      // Require canonical encoding/order to make exact post-import comparison possible.
      if (JSON.stringify(parsed) !== document) fail();
      const db = createDurableSqlDatabase(this.storage);
      const receipt: CanonicalImportReceipt = { schemaVersion: 1, profileFingerprint: this.profile.fingerprint, digest: expectedDigest,
        counts: Object.fromEntries(parsed.tables.map(t => [t.name, t.rows.length])), status: 'imported-unverified' };
      this.storage.transactionSync(() => {
        if(schema(db)!==parsed.schemaVersion)fail();
        if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='canonical_import_v1'").get()) fail();
        // Reject other runtime state: no import over a partially initialized runner.
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
        if (tables.some(t => !names.includes(t.name as keyof typeof columns) && t.name !== 'sqlite_sequence' && !t.name.startsWith('_cf_'))) fail();
        if (names.some(name => (db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n !== 0)) fail();
        if ((db.prepare('SELECT COUNT(*) AS n FROM sqlite_sequence').get() as { n: number }).n !== 0) fail();
        for (const table of parsed.tables) {
          const cols = tableColumns(table.name,parsed.schemaVersion);
          const insert = db.prepare(`INSERT INTO ${table.name} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
          for (const row of table.rows) insert.run(...row);
        }
        for (const sequence of parsed.sequences) {
          db.prepare('DELETE FROM sqlite_sequence WHERE name=?').run(sequence.name);
          db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)').run(sequence.name, sequence.seq);
        }
        if (JSON.stringify(snapshot(db, this.profile)) !== document) fail();
        db.exec('CREATE TABLE canonical_import_v1 (slot INTEGER PRIMARY KEY CHECK(slot=1), document TEXT NOT NULL)');
        db.prepare('INSERT INTO canonical_import_v1 VALUES(1,?)').run(JSON.stringify(receipt));
      });
      try { await this.storage.sync(); } catch { this.failed = true; throw Error('Canonical import durability uncertain'); }
      return receipt;
    });
    this.tail = pending.then(() => undefined, () => undefined);
    return pending;
  }
}
