# CanvasToNotion v2

Syncs Canvas LMS assignments into Notion with full telemetry: every observed
change is snapshotted locally (SQLite), and Notion is kept as a rich, readable
projection — real page bodies, protected notes sections, and per-assignment
activity logs.

## Cloudflare Worker

The [configured Worker](src/cloudflare/configured-worker.ts) runs the sync
with a SQLite-backed Durable Object and projects Canvas assignments into Notion.
The [configured runtime guide](docs/cloudflare-configured-integration.md)
describes the bindings and local verification. This repository does not
contain production credentials or provisioning inputs. The included Wrangler
configuration is for a dummy Worker, not a production deployment.

Transient Canvas reads get at most one bounded retry. Authorization failures
such as HTTP 401 and 403 are surfaced rather than retried. Run `npm run typecheck`
and `npm test` to verify the Worker and Node implementations without connecting
to a live Canvas or Notion account.

## Node architecture

```
Canvas ──→ SQLite (canonical mirror + snapshots) ──→ Notion (projection)
                │
                └── debug MCP server (sync_status, get_assignment,
                    verify_assignment, force_sync, list_courses)
```

- **Language**: TypeScript (Node ≥22). Official `@notionhq/client` v5.
- **Canvas auth** (swappable backends, in priority order):
  1. `CANVAS_TOKEN` — personal access token (Account → Settings → + New Access Token)
  2. Mobile-QR OAuth — `npm run auth:qr "<decoded QR URL>"` (for schools that disable tokens); depends on Canvas continuing to authorize refreshes
- **Storage**: `data/cantn.sqlite` — courses, assignments, submission state, and
  an append-only `snapshots` table capturing every observed change.
- **Notion layout**: `🎓 Canvas HQ` page → `Assignments` + `Courses` databases,
  related. Created by `npm run setup`. Each assignment page body starts with a
  facts list (due dates, points, status, submission info, Canvas link) followed
  by the full rendered description — enough for agents (Notion MCP) to work
  with assignments without touching Canvas directly.
- **Calendar titles**: assignment titles are prefixed with the class name (for
  example, `[Biology 101] Syllabus Quiz`) so events remain identifiable in
  Notion Calendar.

## Ownership model

| Thing | Owner |
|---|---|
| Mirrored properties (title, dates, status, score, …) | Sync |
| `In Progress`, `Hidden`, `Do Not Sync` checkboxes | You (sync preserves them) |
| Page body `📋 Assignment Details` section | Sync (re-rendered on change) |
| Page body `🗒️ Notes` section | You & agents — sync never touches |
| Page body `🕘 Activity` entries | Sync appends-only |

`Do Not Sync` ✅ freezes a page completely (use instead of the old "Dont show" status).

## Retry behavior

Assignment observations, snapshots, and pending Notion projections commit in one
SQLite transaction. A failed projection stays pending until its properties, details,
and activity writes all finish successfully. Incremental runs retry pending work
for currently observed courses even when Canvas returns no updated assignments.
`Do Not Sync` pages remain pending without writes and catch up after the flag is
cleared. Full syncs also queue unchanged assignments to refresh their details.

The store adds `pending_assignment_projections` on initialization. It cannot infer
which projections failed before this tracking existed; an explicitly requested
full sync is needed to reconcile those older gaps. Keep the SQLite database on
persistent storage and run only one sync writer.

Delivery is at least once: if Notion accepts a write but its response is lost,
updated projections use an assignment+pending-revision Activity receipt so a
sequential retry reuses the same entry. Legacy timestamp-only history is preserved
rather than guessed to be the same receipt. This is not an atomic concurrency
fence: keep a single writer. Details refreshes insert the complete new
section before removing old Details blocks, so an interruption can temporarily
leave duplicate details until the next successful retry. Notes and Activity
blocks retain their original IDs and nested content: sync never deletes or
rebuilds them. Existing pages missing the `🗒️ Notes` heading fail closed; restore
that heading at the ownership boundary before retrying. Only empty pages receive
a new Notes section automatically.

## Setup

```bash
npm install
cp .env.example .env          # fill in CANVAS_DOMAIN, NOTION_TOKEN, NOTION_HQ_PAGE_ID
npm run auth:token -- <token> # verify your Canvas token, then add it to .env
npm run setup                 # creates Canvas HQ databases in Notion
npm run sync                  # first (full) sync
```

Fallback if token creation is ever disabled: `npm run auth:qr -- "<decoded QR URL>"`.

## Deploy (Mac homebase)

```bash
./deploy/bootstrap.sh
```

Installs deps, writes a launchd plist honoring `SYNC_INTERVAL_MINUTES` (default
10), and loads it. Logs land in `data/*.log`.

## Debug MCP

Add to an MCP client config:

```json
{ "command": "npx", "args": ["tsx", "src/mcp/server.ts"], "cwd": "/path/to/CanvasToNotion" }
```

Tools: `sync_status`, `get_assignment(id)`, `verify_assignment(id)` (live
Canvas-vs-store drift check), `force_sync(full?)`, `list_courses`.

## Optional interruption diagnostics

Set `CANTN_DIAGNOSTICS_DIR` to a local directory (for example `data/diagnostics`)
before running the CLI sync. Each process writes a separate private, fsynced
`sync-<random-id>/events.ndjson` file with process identity, five-second
heartbeats, sanitized Notion request starts/settlements, and sync result/pending
counts. URLs, tokens, request/response bodies, assignment content and raw errors
are not included. Logging is disabled when the variable is unset.

A missing `sync_finished` event means no completed result was recorded; neither
a stopped heartbeat nor a local process-exit event proves that a remote write
was rolled back. Retain uncertain attempts and reconcile before retrying. This
is diagnostic evidence, not a durable scheduler, distributed lock or remote
write fence. CLI sync exits nonzero when the completed run reports errors.

Notion read requests have a 25-second transport deadline covering headers and
body consumption, and query POSTs are classified as reads. SDK automatic retries
are disabled. Mutating requests receive no new transport-abort deadline: an
ambiguous write still requires reconciliation, not a blind automatic retry.

Each Notion client refuses new requests while its previous transport is still
unsettled, including after an SDK timeout. This prevents overlap within that
client; it does not fence another process, a new client, or a restarted run.
Do not interpret SDK timeout as proof that a remote mutation was cancelled.
