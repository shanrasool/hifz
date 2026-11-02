# hifz

**One local memory for every AI coding agent on your machine.**

hifz (Arabic حفظ, "preservation") gives Claude Code, Codex, opencode, Gemini CLI, Cursor and Antigravity the same memory: decisions, status, todos, gotchas and preferences, plus a search index over your project docs. When you open an agent in a project, hifz hands it a short project brief. The agent doesn't have to re-read your markdown files to find out where things stand, which saves tokens on every session.

- **Local-first.** Memories are plain markdown files in `~/.hifz/vault`, versioned with git when git is available. The SQLite index is a rebuildable cache. hifz binds to 127.0.0.1 only and sends no telemetry.
- **Agent-agnostic.** One MCP server plus a session-start hook per agent. Adding an agent means adding one adapter.
- **Zero config.** The default for `hifz_ask` and auto-capture is the agent CLI you already have and pay for (`claude`, then `opencode`), so you need no API keys and no local model. Search, brief and write work with no LLM at all.
- **macOS, Linux, Windows.** One self-contained binary, with no Node, Bun or Python required.

## Install

macOS / Linux:

```sh
curl -fsSL https://github.com/shanrasool/hifz/releases/latest/download/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://github.com/shanrasool/hifz/releases/latest/download/install.ps1 | iex
```

The installer downloads the binary for your OS and checks its SHA-256. It then runs `hifz init`, which finds your agents and asks once before wiring hifz into all of them; press Enter to accept. Restart your agents and you're done.

Options: `HIFZ_VERSION=v0.2.0` pins a version, `HIFZ_BIN_DIR=...` changes the install directory, and `HIFZ_NO_INIT=1` skips setup.

## What `hifz init` does

For each installed agent it writes, with a `.bak-hifz` backup of every file it changes:

| Agent | MCP server | Rules block | Session-start brief |
|---|---|---|---|
| Claude Code | `~/.claude.json` | `~/.claude/CLAUDE.md` | `SessionStart` hook (+ `Stop` hook for auto-capture) |
| Codex | `~/.codex/config.toml` | `~/.codex/AGENTS.md` | `~/.codex/hooks.json` `SessionStart`. **Run `/hooks` once in Codex to trust it** |
| opencode | `~/.config/opencode/opencode.json` | `~/.config/opencode/AGENTS.md` | plugin `~/.config/opencode/plugin/hifz.js` |
| Gemini CLI | `~/.gemini/settings.json` | `~/.gemini/GEMINI.md` | `SessionStart` hook |
| Cursor | `~/.cursor/mcp.json` | paste `hifz init --print rules` into Settings → Rules | `~/.cursor/hooks.json` `sessionStart` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/GEMINI.md` | none (the rules tell it to call `hifz_brief`) |

```sh
hifz init                # interactive: Enter wires everything it found
hifz init --yes          # no questions (scripts, CI)
hifz init --dry-run      # show what would change
hifz init --agents claude,codex
hifz init --uninstall    # remove hifz from your agents (memories stay)
hifz init --print mcp    # MCP JSON for any other client (Claude Desktop, Windsurf, Cline, Zed, VS Code...)
hifz init --print rules  # the instructions block to paste into a client's global rules
```

## Bring your existing memory

```sh
hifz import                      # what's available on this machine
hifz import claude               # Claude Code auto-memory (~/.claude/projects/*/memory)
hifz import rules                # instructions in CLAUDE.md / AGENTS.md / GEMINI.md / .cursorrules / .cursor/rules
hifz import json export.json     # a mem0 export, or any JSON / JSONL list of memories
hifz import markdown ~/notes     # an Obsidian vault or Notion export: indexed in place, nothing copied
```

Each command previews first and asks before writing (`--yes` skips the question). Imported memories are tagged `imported`. Running an import again skips everything that's already there.

## Using it

Agents get these MCP tools:

| Tool | What it does |
|---|---|
| `hifz_brief` | status, decisions, todos, preferences and lessons for the current project (also injected at session start) |
| `hifz_search` | keyword (or hybrid) search over memories and project docs; one line per hit |
| `hifz_get` | full text of a memory (`m…`) or doc chunk (`c…`) |
| `hifz_write` | save a decision / status / todo / fact / preference / feedback; the same `key` supersedes the old entry |
| `hifz_close` | mark a todo done, a memory superseded or deleted |
| `hifz_ask` | a model searches memory + docs and answers with citations |
| `agent_run` / `agent_status` / `agent_list` | let one agent delegate work to another (auto modes need your approval) |

The CLI does the same from your shell:

```sh
hifz brief                       # brief for the current directory
hifz search "auth flow"
hifz write --kind decision "Use magic links for login because passwords caused support load."
hifz ask "why did we drop the queue?"
hifz list --kind todo
hifz agents                      # installed agents, wiring, live sessions
hifz models                      # which LLM / embedder runs ask, capture and embeddings
```

## How it works

```
agents ── MCP (stdio) ──┐
hooks ── hifz hook … ───┼──> hifz daemon (127.0.0.1, token) ──> ~/.hifz/vault  (markdown, git)
CLI ────────────────────┘                                   └─> ~/.hifz/index.db (SQLite FTS5 + vectors)
```

- **One writer.** A small daemon owns the vault and the index. It starts automatically the first time anything needs it, so there's no service to install. `hifz daemon autostart on --apply` is available if you want it running from login (launchd, systemd `--user` or Task Scheduler).
- **Files are the truth.** You can edit or delete memory files by hand. hifz picks the changes up and re-indexes.
- **Projects** are found automatically: any git repo an agent works in becomes a project. Its markdown docs get indexed so `hifz_search` can answer from them.
- **Auto-capture** (optional): when a session ends, a model reads the new part of the transcript and proposes memories into an inbox (`hifz inbox`). Corrections you state explicitly are saved as lessons right away.

### Search: keyword, vectors, or both

Search is hybrid out of the box. It combines keyword search (SQLite FTS5, BM25) with vector search, so a search for "login bug" also finds "auth token expiry", and fuses the two rankings with reciprocal-rank fusion. Vectors come from a built-in [Model2Vec](https://github.com/MinishLab/model2vec) model (`minishlab/potion-retrieval-32M`, MIT). It runs inside the hifz binary with no server, GPU or API key, at about 20 µs per text. The daemon downloads it (~130 MB, pinned and SHA-256 checked) the first time it runs; until then search is keyword-only. On a slow connection, `model = "minishlab/potion-base-8M"` is ~30 MB but recalls less.

To use a bigger embedder, or none at all:

```toml
# ~/.hifz/config.toml
[models.embed]
provider = "ollama"          # or any OpenAI-compatible /v1/embeddings endpoint; provider = "" turns vectors off
model = "embeddinggemma"
```

You don't need a separate vector database. Personal memory and project docs stay well within what one SQLite file searches in milliseconds.

## Configuration

Everything is optional. `~/.hifz/config.toml` (see [docs/config.example.toml](docs/config.example.toml)):

- `[discovery] roots = ["~/code"]`: index every repo under a folder up front
- `[projects.<name>] path = "..."`: explicit projects, custom doc globs and excludes
- `[models.search|capture|embed]`: `provider = "auto"` (default), `"claude"`, `"opencode"`, or any OpenAI-compatible endpoint (Ollama, llama.cpp, LM Studio, a remote GPU) via `[[providers]]`
- `[delegation]`: rules for agents launching agents

Environment: `HIFZ_HOME` (data dir, default `~/.hifz`), `HIFZ_AUTOSPAWN=0` (never start the daemon automatically), `HIFZ_VAULT_GIT=0` (no git history), `HIFZ_MEM_ALIASES=1` (also list the legacy `mem_*` tool names).

## Build from source

Needs [Bun](https://bun.sh) 1.2+.

```sh
git clone https://github.com/shanrasool/hifz && cd hifz
bun install
bun test packages/
bun scripts/build.ts host        # dist/hifz-<os>-<arch>
./dist/hifz-* init
```

The layout and design are in [ARCHITECTURE.md](ARCHITECTURE.md), and the daemon HTTP API is in [docs/api.md](docs/api.md). To add an agent, add an adapter in `packages/adapters/src/` (detect, install wiring, read sessions, match processes, build launch commands).

## Uninstall

```sh
hifz init --uninstall --yes
hifz daemon stop
rm ~/.local/bin/hifz            # Windows: %LOCALAPPDATA%\hifz\bin\hifz.exe
rm -rf ~/.hifz                  # only if you also want to delete your memories
```

## License

MIT
