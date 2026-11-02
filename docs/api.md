# Daemon API (v1)

Base: `http://127.0.0.1:<port>` (default 4848). The running daemon writes `$HIFZ_HOME/daemon.json` = `{ "port", "pid", "token", "version" }` (mode 0600).

Every request needs header `x-hifz-token: <token>` and Host `127.0.0.1:<port>` or `localhost:<port>` (blocks DNS rebinding). No CORS headers are ever sent. JSON in/out; errors are `{ "error": string, "code": HifzError code }` with 4xx/5xx.

## Memory & search

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | /v1/health | | `{ok, version, uptimeMs, counts:{memories, chunks, docs}}` |
| GET | /v1/search | `q, project?, area?, kind?, limit?(≤50), mode?=hybrid\|keyword, docs?=1` | `SearchHit[]` (hybrid = FTS + vectors fused by RRF when an embedder is configured, else keyword) |
| GET | /v1/memories | `project?, kind?, status?=active, limit?` | `Memory[]` |
| GET | /v1/memories/:id | | `Memory & {chain: MemoryRef[]}` |
| POST | /v1/memories | `WriteInput` | `WriteResult` |
| POST | /v1/memories/:id/close | `{status}` | `Memory` |
| PATCH | /v1/memories/:id | `{body?, tags?, links?, area?}` (in-place edit, no supersede) | `Memory` |
| GET | /v1/chunks/:id | `around?(≤3)` | `ChunkView` |
| GET | /v1/brief | `cwd?` or `project?, area?` | `{text}` |
| GET | /v1/projects | | `Project[]` |
| GET | /v1/scope | `cwd` | `Scope` |
| POST | /v1/reindex | `{project?, full?}` | `ReindexResult` |
| GET | /v1/graph | `project?` | `{nodes, edges}` |

## Agents & runs

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | /v1/agents | | `AgentInfo[]` (installed adapters + live processes; live sessions carry `title`, `state` working·waiting·idle·stuck, `activity` and open `alerts` from the session monitor) |
| POST | /v1/agents/:agent/:pid/stop | | `{ok, pid, signal, runId}` — SIGTERM, SIGKILL after 5s. Only pids the watcher matched as that agent (404 otherwise); a hifz run is marked stopped too |
| GET | /v1/sessions | `project?, agent?, since?, limit?` | `SessionSummary[]` (timeline) |
| GET | /v1/sessions/:agent/:id/transcript | `since?` (cursor from `next`), `tail?` (default 200, used when `since` is absent), `cwd?` | `{events: SessionEvent[], next, title, live: {pid, state, runId} \| null}` — the app's read-only session view |
| POST | /v1/runs | `RunRequest` | `Run` (status `pending_approval` or `running`) |
| GET | /v1/runs | `status?` | `Run[]` |
| GET | /v1/runs/:id | | `Run` |
| GET | /v1/runs/:id/output | `since?` (byte offset) | `{text, offset, done}` |
| POST | /v1/runs/:id/approve · /deny · /stop | | `Run` (approval is only ever explicit: `requestedBy` is self-reported and never approves) |
| GET | /v1/runs/:id/launch | | `LaunchSpec` (app uses it to spawn an interactive run's PTY) |
| POST | /v1/runs/:id/attach | `{terminalId, pid}` | `Run` (interactive run → `running`) |

## Intelligence

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | /v1/models | | `{providers: ProviderInfo[], tasks: {search, capture, embed}}` |
| PUT | /v1/models/:task | `ModelChoice` | updated choice |
| GET | /v1/config/delegation | | `HifzConfig["delegation"]` |
| PUT | /v1/config/delegation | partial policy `{maxDepth?(0..5), defaultMode?, allow?}` | policy (persisted in `$HIFZ_HOME/delegation.json` over config.toml). 403 `denied` for `autoRequiresApproval` changes or new `mode:"auto"` allow rules: the token is readable by every local agent, so loosening auto-mode approval stays a config.toml edit |
| POST | /v1/ask | `{q, project?, model?: ModelChoice}` | `text/event-stream` of `AskEvent` |
| GET | /v1/inbox | | `InboxItem[]` |
| POST | /v1/inbox/:id/accept | `{edits?: Partial<WriteInput>}` | `WriteResult` |
| POST | /v1/inbox/:id/reject | | `{ok}` |
| POST | /v1/capture | `{agent, sessionId, transcriptPath?, cwd}` | `{queued}` (called by hooks) |

## Self-improvement

The daemon's session monitor tails every live agent transcript (incrementally, newest 512 KB on first sight) and raises alerts — detect and suggest only, nothing is sent to an agent:

- `error-loop` (warn): 3+ tool calls failing in a row; clears on the next success.
- `repeat` (warn): the same tool call 4+ times among the last 12 (mem/todo tools ignored).
- `correction` (info): the latest user message pushes back on the agent ("no, …", "don't …", "why did you …").

Each alert carries up to 3 matching lessons (`feedback` memories, `REJECTED:` decisions) found by keyword search. Lessons are `feedback` memories tagged `lesson`; `hifz_brief` lists the 5 newest for the project + global under `lessons (mistakes not to repeat)`. Capture extracts lessons too: confidence ≥ 0.9 (explicit user correction) is written directly, the rest go to the inbox.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | /v1/alerts | | `Alert[]` (open, newest first) |
| POST | /v1/alerts/:id/dismiss | | `{ok}` — stays dismissed until its detail changes |
| GET | /v1/lessons | | `(Memory & {hits})[]` — hits = times suggested for a live problem since daemon start |
| POST | /v1/lessons/review | `{agent, sessionId, cwd}?` | `{queued}` — re-reads that session (or the last 10 that raised alerts) with the lesson-only capture prompt; results follow the capture rules above |

## Events

With `models.embed` set, the daemon embeds new memories and chunks in the background (at start, after writes and reindexes) and reports `index.progress` with `phase:"embed"`.

`GET /v1/events` upgrades to WebSocket (token via `?token=`). Server pushes `HifzEvent` JSON: `memory.written`, `memory.closed`, `index.progress`, `agent.updated`, `run.created`, `run.updated`, `run.output`, `inbox.added`, `inbox.resolved`, `alert.raised`, `alert.cleared`.

Types for every name above live in `packages/core/src/types.ts`.

## MCP tools (packages/mcp)

`hifz_search`, `hifz_get`, `hifz_write`, `hifz_close`, `hifz_brief`, `hifz_ask`, `agent_run`, `agent_status`, `agent_list`. Aliases: `mem_search`, `mem_get`, `mem_write`, `mem_close`, `mem_brief` (same schemas as legacy `~/.mem/mem.ts`). Text results stay terse (one line per hit, `m12`/`c345` ids) to save agent tokens.
