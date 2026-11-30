# Dummy bounded wake composition and disabled deployment scaffold

This increment is local only. `wrangler.dummy.jsonc` points to an inert Worker:
HTTP always returns 404, cron and alarm handlers do nothing, routes and preview
URLs are disabled, and there are no cron expressions or credentials. The SQLite
class migration is a proposed **new dummy namespace**, not a production migration.
No deployment or resource creation was performed. Wrangler is not installed or
locked here, so schema validation/deploy dry-run remains outstanding; esbuild and
actual workerd validate the entry point locally.

`test/fixtures/cloudflare-canonical-alarm-worker.ts` is a separate test-only
composition, never the configured deployment entry point. It connects the actual
canonical source, course projector/seal, coverage, assignment projector, atomic
finalizer and next-cycle modules. Each wake does one source page or one course or
one assignment; coverage and finalization are bounded by their existing manifest
limits. The fixture has one course, two synthetic assignments, synthetic provider
state and dummy encryption material. It is not a general multi-course runtime or
a production verification oracle. Tests advance a controlled delivery timestamp
for multi-cycle cadence, and separately exercise a real workerd alarm delivery.
They do not spend 15 real minutes waiting or measure provider/Cloudflare quotas.

## Admission and recurrence

`dummy-wake.ts` stores revision, cycle, stage and due time in a SQLite row.
A matching due delivery atomically records `running` and awaits durability before
calling a stage. Early/stale/duplicate delivery is ignored. An interrupted step,
failed component verification, or uncertain claim acknowledgment leaves the
running claim blocked across reconstruction. There is no age-based takeover,
reset or automatic replay. The callback's pre/post verification reads the real
compact gate/journal and source checkpoint, not a persisted ready boolean.
Component modules still own their detailed evidence and effect admission.

A verified step persists the next stage/revision. Partial steps remain at their
stage. Finalization schedules next-cycle admission 15 minutes after completion;
other continuations wait 5 seconds. The source stage for the newly admitted cycle
then starts after a continuation delay. Missed delivery does not create catch-up
cycles. No empty assignment batch is emitted before the finalization batch when
there is no work: the finalizer correctly permits only one trailing empty batch.

The fixture alarm reads durable wake identity, invokes the same claim path, then
arms the successor. If the object stops between successor commit and `setAlarm`,
progress may stall. A future trusted trigger can re-arm the same verified ready
wake, but must never reinterpret a running wake as ready. No such repair trigger
is deployed. A duplicate old alarm can at most claim the current due revision,
which is equivalent to a fresh wake; delivery itself does not authorize replay.

## Remaining production gates

- Compose a closed real-provider runtime profile; keep dummy constructor guards.
- Provide bounded authenticated Canvas reads, a serialized explicit refresh step,
  and separately authenticated Notion calls. Dummy tokens expire without refresh.
- Replace fixture in-memory provider readback with actual provider verification,
  counted in the same operation request/deadline budget.
- Generalize course traversal/projection, verified empty-course behavior and
  sanitized diagnostics; don't expose fixture bootstrap/fault/SQL actions.
- Validate approved canonical state import and exclusive ownership of old writers.
- Couple/repair wake-to-alarm arming without clearing uncertainty; test operational
  restart and actual timer recurrence on a private dummy deployment.
- Measure CPU, request counts including verification, physical SQLite and daily
  account usage. Existing 50-request budgets leave no platform-call reserve and
  are not a cost or free-tier fit guarantee. Do not raise plans/limits implicitly.

## Official platform references checked November 4, 2026

- [Alarms](https://developers.cloudflare.com/durable-objects/api/base/): at-least-once
  execution; thrown failures retry with exponential backoff starting at 2 seconds,
  up to six retries. Durable `running` must prevent retrying unresolved effects.
- [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/):
  default 30-second active CPU per invocation, configurable up to 5 minutes; alarm
  handlers have a 15-minute wall-time maximum. These are ceilings, not budgets.
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/):
  Free HTTP/cron CPU is 10 ms; Free subrequests are 50 per invocation; six outgoing
  connections may be active simultaneously. Keep the front Worker thin.
- [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/):
  SQLite classes use `new_sqlite_classes`; `workers_dev`, `preview_urls`, routes
  and triggers must be reviewed explicitly before exposing or enabling a runner.

Ordinary deployment authorization does not authorize new real persistent access,
secret provisioning, real-data upload, paid plan changes or production migrations.
