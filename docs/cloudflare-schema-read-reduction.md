# Fresh schema metadata read reduction

## Scope

This patch changes two production files only: it adds `schema-read-storage.ts`
and lazily wraps the existing configured worker's context/storage in its
constructor. All canonical checks still execute at the same points. There is
no schema migration, index, schema cache, skipped guard, credential change,
retry, new endpoint, cadence change, or persistent-state rewrite.

Only the exact two existing table-membership SQL shapes are optimized:

- `SELECT name FROM sqlite_master WHERE type='table'`
- The same query followed by `AND name=?` with one string binding.

Each invocation consumes fresh native `PRAGMA table_list` metadata synchronously,
selects the main schema, includes ordinary/virtual/shadow tables, excludes views
and the schema pseudo-table, and preserves exact case-sensitive names. Quoted
names are compared in JavaScript, never interpolated into SQL. The pseudo-table
sentinel must appear exactly once with its expected type. Unsupported or
malformed metadata, missing metrics, or an unavailable PRAGMA cause the exact
original SQL query to run instead. This fallback may cost reads, but does not
remove a safety check.

Native context, storage, and SQL receivers remain intact through lazy proxies.
No SQL is accessed merely by constructing a disabled worker. Non-target queries,
transactions, sync, KV, and alarms are delegated unchanged. The facade caches
only its object wrappers, never metadata or query results.

## Reproduction

Use the exact lockfile and a supported Node version (22 or newer). With installed
dependencies, run from the repository root:

```
npm run typecheck
node --import tsx --test --test-concurrency=1 test/*.test.ts
node profiling/calibrated-profile.mjs
node profiling/safety-check.mjs
node profiling/verify-results.mjs
```

The profiling worker is a LOCAL SYNTHETIC TEST ONLY. Never deploy it or bind it
to production. Miniflare's outbound network is disabled. It imports the current
source and exercises the actual configured-worker constructor wrapper. Tokens,
provider responses, IDs, rows and clocks are deterministic fixture values.

The calibration has 8 courses, 66 observed assignments, 84 retained assignments
on steady cycles (16 archival markers), 21 tables, 8 indexes, and retained run
history including one explicitly dispositioned historical running record.
`cursor.rowsRead` and `rowsWritten` are sampled after native cursor consumption.
Setup, fixture inspection and final result validation are excluded from cycle
metrics. Simulated alarm writes are listed separately and are not presented as
SQL writes or a complete production bill.

Three cycles are compared: an initial 66-assignment projection and two unchanged
incremental cycles. Canonical state, fake provider state and runtime state must
have identical SHA-256 digests across baseline and candidate. Additional
assertions check every query/stage total, preserved historical row and archival
markers, zero pending work, and exactly 60 minutes after completion before the
next cycle starts.

Ten focused safety cases cover both baseline and candidate: normal execution,
a lost accepted create response, a fresh forbidden table, an unclassified
running record, and changed pending-work revision. Namespace/run/revision
failures refuse before new provider calls. The lost-create case makes its
original provider calls before the unknown response; subsequent attempts make
none. Uncertain work stays running with its pending work and journal. Repeat
checks reconstruct fresh runtime and credential-owner objects on the same
storage for lost-create, unclassified-run and revision-drift cases. The foreign
table blocks construction itself. This does not claim to simulate a complete
process or Durable Object cold restart.

## Measured local results

For the second unchanged cycle, baseline used 221,133 SQL rows read and candidate
46,524, a 78.96% reduction. Both used 1,143 SQL rows written, 66 provider requests,
96 alarm steps and 192 simulated alarm writes. The earlier steady cycle used
220,458 versus 45,849 reads. The initial 66-assignment projection used 524,106
versus 230,568 reads; savings depend on workload.

The 221,133-row baseline is close to the independently observed 221,385-row live
cycle, but calibration is not proof of identical production execution. The
production reduction must still be measured on a naturally scheduled cycle.

The known unindexed run-history scan remains unchanged and grows with retained
history. No claim of permanently fixed free-plan usage is made. Other account
usage, provider changes, bursts of changed assignments and runtime changes can
alter totals. The optimization still executes metadata checks and therefore does
not claim a matching percentage CPU/runtime reduction.

## Review and compatibility

Independent review adds six focused tests with 18 malformed/unsupported metadata
fallback cases, 11 non-target SQL shapes and 16 real-workerd schema states.
These cover fresh changes across await/transactions/rollback, exact quoted and
case-sensitive names, views, virtual/shadow tables, sqlite_sequence, native
getters/brands, cursor consumption, context, KV, sync and alarms. Review found
and verified a fallback hardening fix for an absent or malformed schema sentinel.

The minimum-privilege read-only adapters keep their existing allowlists. If such
an adapter does not support the metadata PRAGMA, the facade falls back to the
original allowed SELECT. No new provider capability or deployment binding is
needed.

References:
- https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
- https://developers.cloudflare.com/durable-objects/platform/pricing/
