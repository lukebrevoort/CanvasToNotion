# Private, disabled provisioning

`src/cloudflare/private-provisioning-worker.ts` is a temporary deployment entrypoint, not the recurring worker. It exports the existing `ConfiguredCanvasSyncObject` class name and a named `PrivateProvisioning` service entrypoint. Its default HTTP handler always returns 404, and its alarm handler does nothing. No public routes, workers.dev URL, preview URL, cron or request/body logging may be enabled. Deploy only after the action-time approval in the cutover plan.

The caller must have an authenticated Cloudflare service binding to `PrivateProvisioning` AND the one-time capability. Even another worker in the account cannot provision without that capability and the exact approved manifest. The Durable Object independently verifies the capability, target object ID, profile fingerprint, canonical snapshot digest and nonce.

Trusted deployment bindings:

- `SYNC_ENABLED` must be the literal `false`.
- `SYNC_PROFILE` is the approved nonsecret deployment configuration; the request cannot provide it.
- `SYNC_ACCOUNT_ID` is the independently verified destination account.
- `SYNC_ENVELOPE_KEY` is a fresh 32-byte AES key encoded as base64, stored as a Worker secret. `SYNC_KEY_VERSION` identifies that key.
- `PROVISION_CAPABILITY` is a separate random 32-byte secret encoded as 64 lowercase hex characters, stored as a Worker secret. Never reuse it for activation.
- `PROVISION_MANIFEST` is the reviewed JSON object below, with a lifetime no longer than one hour.
- `PROVISION_OBJECT_NAME` independently pins the chosen object name, including before the final manifest exists. The manifest must match it.
- `SYNC_OBJECT` binds to the SQLite `ConfiguredCanvasSyncObject` namespace.

Manifest fields: `version:1`, `accountId` (32 hex), `objectName`, `objectId` (64 hex), `profileFingerprint` (64 hex), `snapshotDigest` (64 hex), `nonce` (fresh 64 hex), `issuedAt`/`expiresAt` (epoch milliseconds), and `cutoverReference` (the recorded independently verified containment evidence, prefixed `CF_`). The account binding is an assertion checked against the manifest; deployment tooling/control-plane evidence must establish the actual account and namespace. Do not treat a matching string as platform attestation.

The object ID must be obtained for the exact object name in the actual approved namespace and included in the reviewed manifest before transfer. The authenticated private `GET /resolve` route works with an absent manifest, disabled sync, the trusted object name/account/profile bindings and capability. It calls only `idFromName`, never `get` or object storage; returns the object ID and nonsecret profile/account/name. Use `resolve-local.ts` with stdin JSON containing only `capability` through the same loopback bridge. This resolves the name before any real-state transfer; it does not independently attest the control-plane account. There is no request-provided namespace, profile, key, SQL, object name or destination override.

## One-use behavior

After authenticating and validating the snapshot digest, the object checks that no application tables exist. It durably writes a claim under `private-provisioning-claim-v1` in its own KV storage before creating any schema. It then creates the empty canonical schema, invokes `CanonicalStateImporter`, seals the supplied provider credentials through `ConfiguredCredentialOwner`, and invokes `ConfiguredSyncRuntime.initialize`. It verifies ready state, hashes the resulting full canonical snapshot (including bootstrap's new run and updated sequence), and records that `initializedDigest` in the completed claim. It never calls a provider or arms an alarm.

Any claimed attempt, including one interrupted by a failed durability acknowledgment, rejects subsequent provisioning across object reconstruction. Changing the manifest nonce cannot bypass this. Inspect and reconcile through a separately reviewed action; there is no retry/reset/overwrite endpoint. A bad credential payload can therefore consume an attempt after import, intentionally requiring inspection rather than replay.

The success response contains only disabled status, profile fingerprint, snapshot digest, row counts and object ID. It never returns credentials, assignment content, SQL rows or arbitrary error messages.

## Local helper

Use a local-only Wrangler config whose `main` is `src/cloudflare/private-provisioning-bridge.ts`, `dev.ip` is `127.0.0.1`, and service binding is:

```json
{"binding":"PRIVATE_PROVISIONING","service":"<approved deployed Worker name>","entrypoint":"PrivateProvisioning","remote":true}
```

The account ID must match the approved deployment. This helper must never be deployed. Cloudflare's remote service binding reaches the deployed private Worker, which reaches its own Durable Object; do not attempt an unsupported direct remote Durable Object binding.

After approved provider consent, prepare the request through protected local input. Input JSON has exactly `capability`, `nonce`, `document` (canonical export string) and `credentials`. Credential fields are the existing initializer's `canvasAccessToken`, `canvasRefreshToken`, `canvasClientId`, `canvasClientSecret`, `canvasExpiresAt`, `notionAccessToken`. Keep any temporary input file mode 0600 outside the repository; do not paste credentials into chat, shell arguments, logs or Library. Avoid shell tracing. The helper accepts a pipe or redirected stdin:

```sh
node --import tsx src/cloudflare/provision-local.ts http://127.0.0.1:8787 < /private/approved-provisioning-input.json
```

The helper refuses non-loopback destinations and redirects, sends once with a 60-second timeout, and prints only a fixed success/failure message. Failure or timeout is an uncertain outcome, not permission to retry. Delete temporary secret material using the approved local lifecycle after evidence is secured.

After private readback, remove the temporary provisioning entrypoint and capability and deploy the reviewed normal runtime/activation path. Activation is separate approval and code, using a separate capability and manifest; provisioning success does not authorize it.

### Persisted readback before removing provisioning access

The private `GET /status` route uses the same service binding, capability, unexpired manifest, pinned object/profile and literal `SYNC_ENABLED=false`. It is serialized with provisioning and never creates a schema, changes a claim, decrypts credentials, refreshes a token, contacts a provider, calls `sync()`, or arms/changes an alarm. Existing validation code runs behind a SELECT/PRAGMA-table-info-only storage adapter; a mutation attempt fails closed. Missing tables, a partial/claimed attempt, a mismatched receipt or claim, any activation claim, an existing alarm, advanced runtime state, or an expired manifest return a fixed failure with no state content.

It verifies the completed claim's original nonce/digest, the persisted import receipt's profile/digest and six counts, matching current row counts (plus the one bootstrap sync run), credential metadata at ready generation zero, and the coherent initial runtime/source/journal/gate/wake. It also reexports the complete canonical state through the read-only adapter and checks its digest against the completed claim's `initializedDigest`, covering row contents and sequence high-water marks so same-count edits fail. The allowlisted response contains `status: provisioned-disabled-verified`, object/profile/digest identifiers, imported counts, key version, initial readiness and `alarm: null`; it never returns credentials, snapshots, assignment text, or free-form diagnostic data. The response has `Cache-Control: no-store`.

Use the existing local provisioning bridge and pass protected stdin JSON containing exactly `capability`, `objectId`, `profileFingerprint`, and `digest` to:

```sh
node --import tsx src/cloudflare/status-local.ts http://127.0.0.1:8787 < /private/approved-status-input.json
```

The helper makes one loopback GET with redirects forbidden. It bounds input/output sizes, validates every returned field and nested shape, and compares the returned identifiers/digest to the expected input before printing the nonsecret receipt. A generic failure prints no server body. Save the validated receipt and repeat status after worker/object reconstruction while the approved manifest remains valid, then compare the receipts before removing the temporary provisioning access. An expired manifest requires a separately reviewed renewal retaining the original nonce/digest, not a replay of provisioning.

“Verified” here means consistent persisted provisioning/readiness evidence and canonical content matching the completed bootstrap checkpoint. It does not validate decrypted credential contents, live provider access, old-writer containment, or live sync success. Those remain separate cutover checks. Status success does not authorize activation or a retry of an uncertain action.

The activation helper uses `src/cloudflare/private-activation-bridge.ts` locally with binding `PRIVATE_ACTIVATION`, remote service `<approved Worker name>`, entrypoint `PrivateActivation`, and loopback-only dev settings. After the separate activation approval and deployment of `private-activation-worker.ts`, pass stdin JSON containing only its fresh `capability` to `node --import tsx src/cloudflare/activate-local.ts http://127.0.0.1:8787`. It sends a bodyless authenticated POST to `/activate`, once, and prints a fixed result. The trusted `ACTIVATION_MANIFEST` and `SYNC_ENABLED=true` reside on the deployment, not in the request. Neither helper enables a flag or changes a manifest. Remove the temporary activation entrypoint and capability after live verification, retaining the normal runtime class and its alarm.

## Verification and limits

The test suite runs the actual temporary Worker and named service binding in local workerd with fake credentials and outbound requests forbidden. It verifies read-only object resolution without creating an object database, successful trusted import/initialization, encrypted credential storage, no alarm, public-default denial, invalid capability/origin/digest/expiry/enabled-state denial and durable refusal after restart or nonce changes. It then switches to the separate activation module and proves that a ready initial wake is armed once and cannot be replayed after restart. The test sets that wake in the future solely for deterministic local observation; it does not execute real provider work. This proves the local mechanism, not authenticated remote service connectivity or real provider authorization. Verify the approved remote binding configuration before any real input transfer.

Requests are bounded to 9 MiB; canonical transfer has its own smaller bound and row limits. Oversized input fails closed. Preflight must reserve capacity for bootstrap's additional sync-run row and sequence update, including the conservative export byte estimate, not merely fit the original snapshot under the transfer limit. If the post-initialization digest export exceeds its bound, the already-consumed claim stays incomplete and status/activation refuse; do not retry or reset it. Production snapshot counts/size and provider authorization remain preflight requirements.
