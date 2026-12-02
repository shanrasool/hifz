# hifz — architecture

hifz (Arabic: حفظ, "preservation / memorization") is a local-first memory layer shared by every AI coding agent on a machine — Claude Code, Codex, opencode, Gemini CLI, Antigravity (agy), Cursor — plus a desktop control room to see, search, and steer them.

## Principles

1. **Files are the truth.** Every memory is a small markdown file in a git-tracked vault. Everything else (SQLite, vectors) is a cache that can be rebuilt from the vault + project docs.
2. **One writer per machine.** A single daemon owns the index and the vault. MCP servers, the CLI and the app are thin clients. No OS service is needed: the first client that finds no daemon starts one (detached, behind `daemon.spawn.lock` so concurrent agents start only one; `HIFZ_AUTOSPAWN=0` turns this off). Clients re-read `daemon.json` and retry when the daemon restarts (new token → 401). If no daemon can be started they fall back to an in-process core (file lock), and the MCP server hands back to the daemon as soon as one answers again.
3. **Agent-agnostic.** Each agent is integrated through an *adapter*: detect, install wiring (MCP + rules + hooks), read transcripts, scan live processes, build launch commands. Adding an agent = adding one adapter.
4. **Model-agnostic.** Agentic search and auto-capture run through a *brain* chosen per task: Claude (any model), opencode (any provider/model), or any OpenAI-compatible endpoint (Ollama, llama-server, LM Studio, remote GPU box).
5. **Human in the loop.** Auto-captured memories land in an inbox. Agent-launched agents with auto/skip-permission modes require approval in the app.
6. **Local by default.** Binds 127.0.0.1 only, no telemetry, secrets refused at write time and redacted before anything is sent to a cloud brain.

## Layout

```
packages/core      types, config, vault (md files + git), index (SQLite FTS5 + vectors), search, brief, capture core, migration
packages/daemon    Bun HTTP + WebSocket server: the single writer; watchers; job queue (reindex, embed, capture); runs registry
packages/mcp       stdio MCP server; forwards to daemon, falls back to core
packages/cli       `hifz` command
packages/adapters  one module per agent: claude, codex, opencode, gemini, agy, cursor
packages/brains    LLM providers (claude, opencode, openai-compatible) + embedders + embedding bake-off
app/               Tauri v2 desktop app ("Mission Control"): web UI + Rust PTY terminals, tray, global hotkey
docs/              vault.md, api.md, design/
```

Dependency direction: `core` ← `brains`, `adapters` ← `daemon` ← (`mcp`, `cli`, `app` over HTTP). `core` depends on nothing internal. `mcp`/`cli` may import `core` directly only for the daemon-down fallback.

## Platforms

macOS, Linux and native Windows. OS differences live in `packages/core/src/platform.ts`: binary lookup (PATH + common install dirs, Windows PATHEXT, npm `.cmd` shims run through `cmd.exe`), async process listing (`ps`, or PowerShell CIM on Windows), process cwds (`lsof` on macOS, `/proc` on Linux, none on Windows) and command-line normalization for agent matching. Releases are single `bun build --compile` binaries (`scripts/build.ts`); `hifz daemon autostart` installs a launchd agent, a systemd `--user` unit or a Task Scheduler logon task, all optional because clients start the daemon on demand. Git is optional for the vault (`HIFZ_VAULT_GIT=0` or no git on PATH = plain files, no history).

## Data home

`$HIFZ_HOME` (default `~/.hifz`):

```
config.toml        user config (projects, discovery, models, agents, delegation)
vault/             git repo — the memories (see docs/vault.md)
index.db           SQLite: chunks + FTS5 + vectors + memory mirror + sessions + runs (rebuildable)
inbox/             auto-capture candidates (not synced)
runs/              run logs for launched agents
daemon.json        {port, pid, token} written by the running daemon
```

## Key flows

- **Search** (`hifz_search`): FTS5 BM25 over memories + doc chunks, optionally fused with vector similarity (reciprocal-rank fusion), boosted by current project/area, deduped per file.
- **Ask** (`hifz_ask` / app ⌘K): a brain runs an agent loop with tools `search`, `get`, `list`, `brief` against the core and streams an answer with `[m123]` / `[c456]` citations.
- **Write**: validate → secret check → resolve project/area from scope → if `key` matches an active memory in that project, mark old one superseded → write md file → git commit → update index → emit `memory.written`.
- **Capture**: on session end (Claude Stop hook, opencode `session.idle` plugin event, Codex/Gemini via transcript watcher) the daemon reads the new transcript slice, a brain extracts candidate memories, they land in `inbox/`. User keeps/edits/drops in the app.
- **Self-improve**: the daemon's session monitor tails every live transcript, derives each agent's state (working / waiting / idle / stuck) and raises alerts for error loops, repeated calls and user corrections, each with matching past lessons. It only suggests; the user hands a fix to the agent from the app. Lessons (`feedback` tagged `lesson`) come from capture (explicit corrections auto-saved, the rest via inbox) and reach every agent through `hifz_brief`. See docs/api.md#self-improvement.
- **Delegate** (`agent_run`): any agent asks the daemon to run another agent (headless or in an app terminal) with a permission mode. Modes that skip permissions need approval in the app. Depth ≤ 2, tracked via `HIFZ_RUN_PARENT` env.

## Compatibility with the legacy `mem`

MCP tool names `mem_search`, `mem_get`, `mem_write`, `mem_close`, `mem_brief` are kept as aliases of the `hifz_*` tools so existing agent rule files keep working during cutover. `hifz migrate --from ~/.mem/mem.db` converts legacy memories (ids preserved as `m<number>`).
