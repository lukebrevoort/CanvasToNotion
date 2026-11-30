# Private live status

The temporary activation deployment supports authenticated `GET /live-status` on its existing named `PrivateActivation` service entrypoint. Default HTTP remains404. The same loopback activation bridge supports the read path; no extra public route or persistent credential is introduced. The normal configured Worker still has no read endpoint, so collect readback before replacing the temporary activation entrypoint.

Status requires the exact unexpired activation capability/manifest, pinned account/object/profile/import, completed provisioning claim, and matching consumed activation claim. It cannot activate, rearm, repair, initialize, decrypt, refresh or contact providers. It constructs no sync runtime or credential owner; known SQL evidence is read through a SELECT-only adapter, with journal/coordinator/wake read-only validation. Evidence and alarm are reread before response; inconsistent/transitional snapshots return a fixed409 rather than claiming completion.

The response contains only fixed enums, run timestamps/IDs/counters, numeric cycle/revision/coverage/pending totals, and wake/actual-alarm times. No assignment/course IDs, titles, content, credentials, raw errors or historical plan is returned. `pending` is the global canonical pending count. `captured`, `acknowledged`, and `deferred` describe the current captured projection set. `ready` means coherent persisted readiness, not a claim that an alarm fired or a provider was rechecked.

`latestCompletedNewRun` excludes imported run43/run44 history. It becomes non-null only for a finalized new cycle or the explicitly archived previous new cycle. `completedNewCycles` counts those new cycles. `in-progress-or-blocked` does not distinguish a currently executing operation from an interrupted one and never authorizes replay. An absent or overdue alarm must be interpreted separately; status does not change it.

Protected stdin for `live-status-local.ts` is exactly `{capability,objectId,profileFingerprint,digest}`. With the existing loopback bridge on8789:

```sh
node --import tsx src/cloudflare/live-status-local.ts http://127.0.0.1:8789 < /private/approved-live-status-input.json
```

The helper performs one GET, forbids redirects, bounds output to8KiB and validates exact nested output fields/target bindings before printing. Failure prints only a fixed message. Manifest expiry remains enforced; status is not a renewal or permission to broaden access. Tests use synthetic records and the local service-binding fixture only.
