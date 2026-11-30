import { assertRuntimeNamespace } from './runtime-namespace.js';
import type { CompactState, CompactStorage, CompactTransaction } from "./compact-journal.js";
import type { DurableSqlStorage } from "./sqlite-storage.js";

/** Experimental single-row ledger. A bounded prototype, not a full mirror store.
 * transactionSync provides isolation; sync is awaited BEFORE an effect is allowed.
 * A failed durability acknowledgment permanently blocks this adapter instance.
 */
class CompactSqlStorageKernel implements CompactStorage {
  private failed = false;
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly storage: DurableSqlStorage, private readonly configured = false, private readonly readOnly = false) {}
  private get table() { return this.configured ? "configured_compact_journal_v3" : "synthetic_compact_journal_v2"; }

  transaction<T>(callback: (transaction: CompactTransaction) => T): Promise<T> {
    const pending = this.tail.then(() => this.commit(callback));
    this.tail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async commit<T>(callback: (transaction: CompactTransaction) => T): Promise<T> {
    if (this.failed) throw new Error("Compact ledger durability is uncertain");
    const value = this.storage.transactionSync(() => {
      assertRuntimeNamespace(this.storage, this.configured);
      for (const legacy of ["sync_journal_v1", "synthetic_coordinator_v1", this.configured ? "synthetic_compact_journal_v2" : "configured_compact_journal_v3"]) {
        if (this.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?", legacy).toArray().length &&
            this.storage.sql.exec(`SELECT slot FROM ${legacy} WHERE slot=1`).toArray().length) throw new Error("Fresh compact storage required");
      }
      if (!this.readOnly) this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${this.table} (slot INTEGER PRIMARY KEY CHECK (slot = 1), document TEXT NOT NULL)`);
      let open = true;
      const assertOpen = () => { if (!open) throw new Error("Compact ledger transaction has closed"); };
      const transaction: CompactTransaction = {
        get: () => {
          assertOpen();
          const rows = this.storage.sql.exec<{ document: string }>(`SELECT document FROM ${this.table} WHERE slot = 1`).toArray();
          if (rows.length > 1) throw new Error("Ambiguous ledger state");
          if (!rows.length) return undefined;
          const state = JSON.parse(rows[0]!.document) as CompactState;
          if (state.schemaVersion !== (this.configured ? 3 : 2)) throw new Error("Wrong compact storage mode");
          return state;
        },
        put: state => {
          assertOpen();
          if (this.readOnly) throw new Error("Read-only compact inspection");
          if (state.schemaVersion !== (this.configured ? 3 : 2)) throw new Error("Wrong compact storage mode");
          const document = JSON.stringify(state);
          if (new TextEncoder().encode(document).byteLength > 65_536) throw new Error("Prototype ledger capacity exceeded");
          this.storage.sql.exec(`INSERT INTO ${this.table} (slot, document) VALUES (1, ?) ON CONFLICT(slot) DO UPDATE SET document = excluded.document`, document);
        },
      };
      try {
        const result = callback(transaction);
        if (result && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") throw new Error("Synchronous ledger transaction required");
        return result;
      } finally { open = false; }
    });
    try { if (!this.readOnly) await this.storage.sync(); }
    catch { this.failed = true; throw new Error("Compact ledger durability is uncertain"); }
    return value;
  }
}

export class DurableSqlCompactStorage extends CompactSqlStorageKernel {
  constructor(storage: DurableSqlStorage) { super(storage, false); }
}
/** Fresh configured evidence only, never a migration of synthetic/V1 records. */
export class DurableSqlConfiguredStorage extends CompactSqlStorageKernel {
  constructor(storage: DurableSqlStorage) { super(storage, true); }
}
/** Existing evidence only: missing tables fail, and writes/sync are forbidden. */
export class ReadOnlyConfiguredJournalStorage extends CompactSqlStorageKernel {
  constructor(storage: DurableSqlStorage) { super(storage, true, true); }
}
