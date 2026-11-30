# Historical unresolved-run disposition candidate

Prepared 2026-11-04. Isolated source/tests only. This is NOT a deployment, live
import, production migration, credential operation or permission to activate.

## Why a code change is necessary

The current configured bootstrap refuses any running sync_runs row. The configured
next-cycle path repeats that blanket test. Relabeling the old row as successful,
finished, aborted or terminated would either lose audit truth or assert knowledge
we do not have. Deleting history or clearing the old marker is not acceptable.

This patch retains every canonical row and original status. A separate immutable
configured_historical_disposition_v1 receipt documents a narrowly scoped decision:
exclude exact imported history from this new configured writer's admission checks.
The receipt is not a terminal execution record and never makes the old run eligible
for replay or advances its watermark.

## Truthful semantics

The plan explicitly retains:
- oldExecutorTermination: unproven
- oldRemoteEffects: unresolved
- residualCanvasAccess: accepted-unproven

The old run stays status=running, with its original null finished_at, counters and
error untouched. This means unresolved historical execution, not evidence that a
process is currently alive. The receipt explains its disposition in the new writer
scope without rewriting the past. A successful newer row is a chronology boundary,
NOT proof that the old executor ended or its requests settled.

## Explicit bounded plan, never automatic classification

Provisioning and activation both require a version-2 manifest carrying the same
historicalDisposition plan. Version 1 cannot bypass a running row or activate a
runtime that has such a disposition. The plan is allowed only in trusted deployment
bindings, never selected by an unauthenticated/public request. Its fields are:
- version=1; exact profileFingerprint, snapshotDigest and cutoverReference
- decision=exclude-exact-imported-history-from-new-writer
- decidedAt, authorizationReference, notionCredentialRevocationReference
- the three truthful uncertainty fields above
- originalRuns: 1–16 exact original running rows, sorted by strictly increasing ID

Every original row includes all eight sync_runs fields. No normalization, invented
end time, dropped error or changed counter is allowed. The import must contain an
actually newer latest successful row with null or exactly empty error and sensible start/finish
times. Current/latest unfinished rows and unlisted running rows still refuse.

The receipt and its exact approved plan are checked during bootstrap, every
configured runtime admission and next-cycle publication. Any historical-row edit,
missing/changed receipt, wrong profile/import/cutover binding, additional running
row, or attempt to classify the current active run fails closed. The runtime copies
the approved plan into its own durable state, preserving the exact binding across
reconstruction. No update/delete/reset API for this receipt exists.

The configured runtime uses its own next-cycle path. The older synthetic-only
CanonicalNextCycle test/prototype remains strict and unchanged.

## Provisioning, readback and activation

Snapshot preflight occurs before the one-use provisioning claim. A version-1
snapshot with unresolved rows or a malformed version-2 plan is rejected without
stranding the object in a known-doomed bootstrap. This check never edits the
snapshot. Import still verifies the exact snapshot digest and original row counts.

The separate disposition table is created and synced once, before the first new
source run. A durability error remains uncertain; receipt/table existence prevents
reuse. No reset/retry follows a partial failure. Canonical export/readback still
covers the original six tables plus bootstrap's new run, without silently rewriting
historical rows or pending revisions. Private status additionally compares the
exact disposition to the trusted manifest and verifies runtime readiness read-only.

Version-2 activation checks its exact plan before consuming its activation claim
and again before arming. Version-1 retains its original claim-before-runtime failure
semantics. Both still require the existing private one-use capability and all
normal readiness checks. Default public routes remain 404; tests block provider
access during provisioning and activation.

## Operator checklist before any real cutover

1. Review the patch on the exact current candidate and rerun its full checks. The
   supplied patch is against the current handoff, not the stale cloud prototype.
2. Independently verify the authoritative snapshot/provenance and preserve the old
   database, marker, backup and telemetry. Do not modify run43 to accommodate import.
3. Verify the exact old Notion credential revocation evidence. Do not equate this
   with executor termination or proof that already-authorized remote effects ended.
4. Verify the approved new isolated state/credential scope and confirm the user's
   authorization covers proceeding with remaining old Canvas-refresh and remote-
   effect uncertainty. CF_ reference strings merely identify evidence; they do not
   prove it or confer permission themselves.
5. Build originalRuns from the exact approved snapshot. Bind it to that snapshot's
   digest, the exact destination profile, cutover reference and decision time. Use
   matching version-2 provisioning and activation manifests. Never fabricate fields
   or automatically add a newly found running row to the list.
6. Provision disabled exactly once only after required approval. Verify private
   readback, unchanged old rows/pending state and coherent fresh runtime. A lost or
   uncertain response requires inspection, not rerun/reset.
7. Activate only through separately approved private activation. Continue the
   established provider, human-content, scheduler and telemetry checks. This patch
   supplies no remote fence and does not remove other cutover gates.

Disposition receipts are deliberately not silently transferred by generic canonical
export. A later migration retaining an unresolved row will again refuse unless a
new explicitly reviewed disposition is supplied for that destination and snapshot.

## Verification and scope

- Full current-source suite: 482 passed, 0 failed, 0 skipped.
- TypeScript typecheck passed.
- 16 new tests include exact run43 preservation through two mocked cycles and
  restarts, run44 as initial watermark, unchanged unrelated pending/meta rows,
  current/unlisted/changed-row refusal, wrong/missing evidence, contradictory
  successful anchors, durable failure/no retry, read-only status, and actual
  workerd private version-2 provisioning/status/activation with provider calls
  disabled.
- Independent reviewer added 8 tests and verified the chronology-anchor fix and
  version-1 activation compatibility. No remaining implementation blocker found.
- The first full run exposed version-1 activation claim timing regression; it was
  corrected and the final full suite rerun passed. No claim of live validation.
