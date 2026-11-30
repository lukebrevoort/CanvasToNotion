# Configured provider foundation

This is an offline-tested production-capable I/O foundation, not an activated
canonical runner, OAuth refresh implementation, migration or deployment.

## Trusted integration boundary

`createRuntimeProfile` accepts only deployment-owner configuration: deployment ID,
exact Canvas HTTPS origin and expected Canvas user ID, and the four Notion
database/data-source IDs. It captures, normalizes, freezes and fingerprints this
configuration. Only factory-created profiles are accepted by provider factories.
Never expose this factory through caller-supplied HTTP/RPC configuration.

Persist `profile.fingerprint` alongside the canonical binding and require
`assertRuntimeProfile(profile, persistedFingerprint)` before work. This is a
configuration commitment, not a signature or proof of remote account ownership.
The deployment owner must verify account/destination relationships. Changing
configuration is not permission to adopt an existing journal under new bindings.
Secret values are deliberately absent from the fingerprint. Credential generation,
key version, admission, and refresh ownership belong to the future auth/runner
integration and must be checked separately.

`createCanvasProvider(profile, { canvasAccessToken }, options)` exposes only self,
submission, and fixed list-endpoint GET operations. Self checks expected identity.
Pagination accepts only the same origin, endpoint and original filters, plus a
bounded page cursor. The caller still owns Link parsing, cycle detection, item
validation, page persistence, and incremental coverage verification.

`createNotionProvider(profile, { notionAccessToken }, options)` exposes the SDK
subset consumed by projector-core. Queries and page creation are restricted to
the configured data sources/databases. Other page/block references must be valid
UUIDs; the trusted canonical runner must establish mapping membership and parent
relationships before passing these references. UUID validity is not authorization.
Retrieve/update/delete responses must match the normalized requested page/block
ID. Malformed or mismatched responses permanently fence operation completion
and subsequent dispatch. This does not verify parent membership or projected
properties. Before assignment mutation, the real runner must verify a live page
in the configured destination and a strictly boolean Do Not Sync checkbox;
missing or malformed evidence must block writes.

The API version is pinned to 2025-09-03. Page creation currently preserves the
existing projector's database_id parent contract; authenticated destination/API
compatibility verification remains a gate before activation.

Supply separate Canvas and Notion credentials, an explicit fetch port and a
bounded whole-operation lifetime. There is no global-fetch fallback. Credentials
are captured only for that operation, attached inside the bounded transport, and
never written to diagnostics. Neither client refreshes, retries, loads credentials
or persists tokens. The runner must obtain tokens through its admitted auth owner,
verify sufficient validity, and dispose of the operation after completion.

## Shared transport and preserved fixture boundaries

`transport-core.ts` is an internal kernel, not a public configuration API.
`transport.ts` remains the strict Synthetic wrapper and drops unrecognized auth
options. Existing exported error identity and fixture tests are preserved.
The kernel enforces serial dispatch, exact origins, manual redirects, omitted
cookies, byte/deadline/request budgets, cleanup tracking and uncertainty fences.
Call `assertOperationComplete` before accepting a receipt. Timeout/abort is not
proof that a remote effect stopped; `settleStartedRequests` does not clear
uncertainty. No automatic retry is implemented. Known throttling classification
and durable backoff remain future work, not an excuse to reset a journal.

No factory here authorizes an effect. Canonical immutable plans, durable intent,
exact pending-row revalidation, provider readback and terminal acknowledgment must
surround calls. The existing canonical Synthetic classes are intentionally not
connected to these providers yet. Preserve strict dummy rejection tests when
extracting those state machines in a separately reviewed slice.
