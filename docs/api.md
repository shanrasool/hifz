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
| GET | /v1/agents | | `AgentInfo[]` (installed adapters + live processes) |
| GET | /v1/sessions | `project?, agent?, since?, limit?` | `SessionSummary[]` (timeline) |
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

## Events

With `models.embed` set, the daemon embeds new memories and chunks in the background (at start, after writes and reindexes) and reports `index.progress` with `phase:"embed"`.

`GET /v1/events` upgrades to WebSocket (token via `?token=`). Server pushes `HifzEvent` JSON: `memory.written`, `memory.closed`, `index.progress`, `agent.updated`, `run.created`, `run.updated`, `run.output`, `inbox.added`, `inbox.resolved`.

Types for every name above live in `packages/core/src/types.ts`.

## MCP tools (packages/mcp)

`hifz_search`, `hifz_get`, `hifz_write`, `hifz_close`, `hifz_brief`, `hifz_ask`, `agent_run`, `agent_status`, `agent_list`. Aliases: `mem_search`, `mem_get`, `mem_write`, `mem_close`, `mem_brief` (same schemas as legacy `~/.mem/mem.ts`). Text results stay terse (one line per hit, `m12`/`c345` ids) to save agent tokens.
