# Configured sync deployment candidate

The configured runtime now composes source traversal, separately journaled OAuth refresh, course projection, captured pending coverage, assignment projection with authenticated readback, atomic successful-run publication, and the next cycle. It uses one serialized Durable Object and the configured wake driver. Finalization schedules the next cycle after 15 minutes. Each configured course/assignment effect is followed by a durable 60-second cooldown; other intermediate bounded steps are five seconds apart. Notion data-source queries within an effect are at least 400 ms apart, counted against its deadline. Unknown outcomes block instead of replaying writes. Initial catch-up may take approximately a minute per projected item.

`src/cloudflare/configured-worker.ts` is a deployment candidate with no public routes or bootstrap endpoint. It runs alarms only with `SYNC_ENABLED=true`. The checked-in dummy deployment still points to the inert worker. No live deployment, credential provisioning, canonical data transfer or alarm activation has occurred.

## Verified locally

Tests use fake provider data and credentials, including when running in actual workerd. They are not evidence of live Canvas-to-Notion operation.

- Two complete cycles, including source watermark continuity and owner reconstruction between every wake.
- Actual workerd SQLite and a real local alarm callback through two cycles, with outbound networking disabled.
- Changed assignments retain human properties, Notes and historical Activity; frozen pages retain pending revisions without body access or writes.
- Lost mutation response, stale canonical rows, malformed live freeze state and finalization transaction rollback block completion/replay.
- A separately admitted credential refresh continues the source traversal.
- A failed successor alarm re-arm can be repaired by the same owner after durable readiness is revalidated.
- Bootstrap rejects a canonical import whose data changed after its recorded digest.
- Known over-budget Details replacements are refused before mutation.

## Required production cutover evidence and approvals

1. Confirm termination/containment of old cloud run 43. Its elapsed age is not proof. Alternatively establish an enforceable credential boundary that prevents that process and every old writer from writing or refreshing the new deployment's credentials. Keep the Mac writer and previous hourly automation disabled. Run 44's successful supervised result is not a Cloudflare result.
2. Verify the actual Canvas account/origin and exact existing Notion database/data-source pairs and schema. No database recreation or schema changes are part of this migration. The configured provider checks destination schemas and relation targets before mutation.
3. Obtain action-time approval to provision a separate Canvas OAuth credential owner, separate Notion authorization, and the AES-GCM envelope key. The Worker needs only `SYNC_PROFILE`, `SYNC_KEY_VERSION`, `SYNC_ENVELOPE_KEY` and an explicit activation flag; provider credentials live in the encrypted configured credential record. Do not copy the Mac writer's refreshable credential file or use browser-session cookies for recurring access.
4. Obtain action-time approval to transfer the canonical six-table state. It includes user data and free-text metadata, not merely source code. Export only after all canonical writers are quiescent, preserve pending revisions, history, unresolved runs and sequences, verify the SHA-256, and import into an empty trusted canonical schema. An unresolved imported running run intentionally blocks initialization; reconcile it with observed containment evidence rather than deleting it.
5. Use the separately reviewed [private provisioning mechanism](cloudflare-private-provisioning.md) for the identified Cloudflare account, namespace and object. It calls the importer, credential initialization and `ConfiguredSyncRuntime.initialize(expectedImportDigest, cutoverReference)` with exact approved inputs. Its temporary named service entrypoint is not publicly routed. `cutoverReference` names external verified evidence; the string itself is not proof that another writer stopped. Keep `SYNC_ENABLED=false` until provisioning readback and code review pass. Its one-use durable claim intentionally prevents automatic retry after partial or uncertain initialization.
6. Deploy the reviewed commit with no routes/crons, verify the exact profile/namespace/encrypted record/import/initial readiness, and confirm available free-plan limits. Do not enable paid services or automatic upgrades. Read-only live preflight must assess page/body sizes against the bounded operation budget before arming.
7. Approve the single writer cutover, replace provisioning code with `private-activation-worker.ts`, and use a separate expiring activation manifest/capability with `SYNC_ENABLED=true`. Its private service entrypoint can arm only the initial verified ready wake for the exact completed import, profile, object and containment reference; it cannot reset or resume advanced/uncertain work. The capability is durably claimed before arming and cannot be replayed after an uncertain response. Observe an actual changed Canvas assignment in Notion, matching canonical acknowledgment and preserved human content; verify successful-run publication, successor alarm, and a second unattended cycle. Replace the temporary activation entrypoint with `configured-worker.ts` and remove its capability after verification. Only then mark automatic sync active on the Responsibilities Page.

## Limits that must be checked before activation

Each effect shares a maximum 50-request budget and a 20-second production operation deadline, including readback and query pacing. The cooldown conservatively separates connection budgets; other connections can still exhaust Notion's shared workspace allowance. Large Details replacements, deeply nested Notes, API throttling, unexpected pagination, or uncertain responses can block the object. Known excessive replacements fail before writes; this implementation does not split one projection across multiple admissions. SQL payloads are conservatively capped at 1,900,000 UTF-8 bytes per row to fit Cloudflare's 2 MB row limit. Inspect real canonical and destination sizes during the approved read-only preflight; larger inputs require a separately reviewed staged protocol rather than raising the platform limit or automatically retrying.

There is no automatic takeover or uncertain-write reconciliation. Disabling the deployment prevents subsequent alarm work; a currently running admitted operation must be observed to settle before another writer starts. Successful scheduling repair never authorizes replay of a running or uncertain operation.

## Outstanding external blockers

Run 43 containment remains unconfirmed. Separate provider credentials and their provisioning approval, actual canonical export/transfer approval, and a private provisioning deployment have not been supplied. Real end-to-end operation and recurring academic monitoring are therefore still unverified. The prior PR-description update was denied by automatic approval review due to a thread-store recovery deadline; that metadata operation remains blocked and was not retried.
