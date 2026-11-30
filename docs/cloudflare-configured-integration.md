# Configured Cloudflare integration status

Configured components now exist alongside the unchanged synthetic entry points.
The deployed entry point remains inert. These components have only been exercised
with local fixture responses, fake credentials and test databases. They are not a
verified automatic Canvas to Notion deployment.

## Implemented boundaries

- `canonical-transfer.ts` exports the canonical six tables from a consistent SQL
  transaction and imports exact rows, pending revisions, unresolved runs, history
  and SQLite sequence high-water marks into an empty trusted canonical schema.
  Row and conservative encoded-byte preflights bound export materialization.
  Unsupported SQL value types, extra fields, orphan references, wrong hashes,
  occupied runtime state and repeat import are rejected. Import returns only
  `imported-unverified`; it grants no execution or destination authority.
- The compact journal and aggregate gate share their admission/durability kernels
  across closed synthetic and configured wrappers. Configured state uses separate
  tables, schema versions, profile fingerprints, bindings, triggers and digest
  domains. Synthetic and dummy evidence cannot initialize a configured namespace.
  Exact receipt, pending acknowledgment and final publication ordering remain the
  responsibility of the next projection integration slice.
- `configured-auth.ts` encrypts distinct Canvas OAuth and Notion credential fields
  in a profile/generation/key-version-bound envelope. Refresh is explicit and
  journal-owned. Durable refreshing state precedes HTTP, and replacement ciphertext
  precedes the journal receipt. Unknown outcomes remain blocked after restart.
  Token use rechecks expected generation and expiry immediately before release.
  The caller must construct its bounded provider inside that admitted callback.
- `provider-readback.ts` validates live Notion pages against the configured data
  source, Canvas identity and strict checkbox shapes. Bounded block traversal covers
  nested Notes and historical Activity. Optional expected properties, full Details
  section and exact Activity revision text can be verified. Preservation checks
  compare Notes, history prefix, Hidden, In Progress and Do Not Sync. Failure is
  sticky in the provider operation; all verification shares its HTTP/deadline budget.
- Configured Canvas pagination and source-cycle wrappers retain exact endpoint,
  filter, account and checkpoint bindings. They preserve the previous successful
  start watermark, course time zones, group weights and atomic observations.
  Embedded/fallback submission identities are checked before fields are discarded.
  Invalid or failed configured fallback responses remain blocked instead of clearing
  submission fields. Source completion leaves the canonical run running.
- Configured wake delivery arms a watchdog before admitting a bounded step, then
  arms the verified successor after its ready checkpoint. A failed successor arm
  can be repaired by the existing watchdog; running/uncertain work never expires
  or replays. All deliveries must use one serialized owner. The local fixture
  exercises an actual workerd alarm and restart, not a deployed recurring sync.

## What remains to compose

The configured source, journal, credential owner, importer, readback and wake
components are not yet wired into a production runner. Course projection,
assignment planning/projection, coverage, finalization and next-cycle validation
still expose synthetic-only entry points and directly inspect synthetic evidence.
Extract their closed configured wrappers together so they share the configured
profile, exact plan/receipt contracts and atomic same-storage publication. Never
rename synthetic evidence or loosen its public guards to simulate this integration.

A configured step must derive its plan from current durable canonical state,
verify the imported binding and exact current gate, acquire the separate provider
credential inside journal admission, and include readback in the same request and
wall-clock budgets. Revalidate after awaits, record exact provider evidence and
matching canonical acknowledgment atomically, finish the journal, then publish
verified aggregate readiness. Final success and the new watermark must commit
atomically with readiness. Deferred Do Not Sync records retain their pending IDs.
Do not infer completion merely because a provider request or source traversal ended.

The runtime must also validate course/assignment schema and destination relationships,
course mappings, empty-course behavior and the actual authentication wire shapes.
A matching Notes digest can detect concurrent user changes but cannot make remote
reads and later writes atomic. Unknown effects still need evidence-based recovery.

## Provisioning and cutover gates

Real exports contain private coursework and possibly free-form metadata/error
text. This format is not a secret scrubber. Inspect a consistent source backup and
obtain the required data-transfer approval before exporting/uploading real data.
The importer assumes schema constraints/indexes were installed by trusted canonical
setup; it validates column identity and resulting content, not arbitrary supplied DDL.
It must never run over an existing production namespace or recreate its databases.

No actual credentials, state, resources, access grants, schedules or deployments
were changed. Run 43 remains unresolved; do not poll the denied session or treat
elapsed time as termination. Keep prior writers off. A separately verified
termination or enforceable credential boundary is required before live admission.
Provisioning needs action-time authorization and a secure credential path, never
plaintext credentials in chat, logs, artifacts or source control. Preserve one OAuth
refresh owner; the existing Node verifier can implicitly refresh shared credentials.

A near-zero-cost target remains unproven until a private controlled deployment
measures requests (including readback), CPU, storage and account-wide quotas.
Do not enable recurring alarms before a reviewed controlled live cycle and repeat
verification. No new paid plan is authorized by these components.

## Verification commands

Run `npm run typecheck` and `node --import tsx --test test/*.test.ts`.
On macOS use a canonical temporary directory for tests that reject symlinked paths;
local workerd/HTTP fixtures require loopback listening. Test fixtures intercept or
refuse provider traffic. Local alarm delivery is distinct from deployed recurrence.

Cloudflare's [alarm documentation](https://developers.cloudflare.com/durable-objects/api/alarms/)
was checked November 4, 2026: one alarm handler runs at a time per object, alarms
are at least once, and setAlarm replaces the scheduled alarm. HTTP/RPC delivery
would require the same shared serialization as alarm delivery.
