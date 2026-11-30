import type { DurableSqlStorage } from './sqlite-storage.js';
/** Closed namespace separation, not migration authority. Even empty foreign
 * evidence tables indicate an initialization path that must be investigated. */
export function assertRuntimeNamespace(storage: DurableSqlStorage, configured: boolean): void {
  const tables = storage.sql.exec<{name:string}>("SELECT name FROM sqlite_master WHERE type='table'").toArray();
  if (tables.some(({name}) => configured
    ? name.startsWith('synthetic_') || name.startsWith('dummy_') || name === 'sync_journal_v1'
    : name.startsWith('configured_'))) throw Error('Mixed runtime evidence refused');
}
