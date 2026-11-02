# Contributing to hifz

Thanks for helping. hifz is a Bun + TypeScript monorepo. It ships as one compiled binary per OS, so anything you add has to work on macOS, Linux and native Windows without native modules.

## Setup

```sh
bun install
bun test --timeout 30000 packages/    # all tests; set HIFZ_AUTOSPAWN=0 if you have a hifz daemon running
bun run typecheck
bun packages/cli/src/main.ts --help    # run the CLI from source
bun scripts/build.ts host             # build dist/hifz-<os>-<arch> for this machine
```

Point `HIFZ_HOME` at a temp folder when you try things by hand, so your real memories stay out of it:

```sh
HIFZ_HOME=/tmp/hifz-dev bun packages/cli/src/main.ts init --dry-run
```

## Layout

| Package | What it is |
|---|---|
| `packages/core` | vault (markdown + git), SQLite index (FTS5 + vectors), search, brief, projects, OS helpers (`platform.ts`) |
| `packages/daemon` | the single writer: HTTP + WebSocket API on 127.0.0.1, agent watcher, session monitor, delegated runs |
| `packages/mcp` | the stdio MCP server agents talk to; uses the daemon, or opens core directly when the daemon is down |
| `packages/cli` | `hifz` command, setup wizard, importers, hooks, autostart; `main.ts` is the binary's entry point |
| `packages/adapters` | one file per agent (Claude Code, Codex, opencode, Gemini CLI, Cursor, Antigravity) |
| `packages/brains` | LLM providers for `hifz_ask` and capture, embedders (built-in Model2Vec, Ollama, OpenAI-compatible) |
| `app/` | Tauri desktop app (not part of the v1 binary) |

[ARCHITECTURE.md](ARCHITECTURE.md) explains the design, and [docs/api.md](docs/api.md) documents the daemon API.

## Adding an agent

An adapter implements `AgentAdapter` (`packages/core/src/types.ts`). Copy the closest existing one: `gemini.ts` is small, and `claude.ts` is the most complete.

1. `detect()`: find the binary with `findBin` (it handles Windows `.cmd`/`.exe`) and read `--version`.
2. `install()` / `uninstall()` / `wiring()`: return `Edit`s built with the helpers in `wiring.ts`:
   - `jsonEdit` + `setEntry` for the MCP server entry
   - `rulesInstall` for the instructions block
   - `lifecycleHooks` or `flatHooks` for a session-start hook that runs `hifz hook <agent>-start`

   A dry run must not touch disk. A second install must report `none` for every file, and other entries in shared files (other MCP servers, other hooks) must survive.
3. `sessions()` / `transcript()`: read the agent's own session store and map it to `SessionEvent`s. Stream large files with `eachLine` (`util.ts`) instead of reading them whole.
4. `matchProcess()` / `liveInfo()`: recognize the running CLI in a process list. Command lines are normalized (forward slashes, no `.exe`) before matching.
5. `launch()`: the argv for a delegated run, headless and interactive.
6. If the agent's session-start hook expects a specific output format, add the agent to `START_AGENTS` and `formatStart` in `packages/cli/src/hooks.ts`.
7. Register it in `packages/adapters/src/index.ts`, then add it to the `every adapter` loop in `test/install.test.ts` and to the table in the README.

## Pull requests

- Keep commits focused, and explain *why* in the message.
- Add a test with every fix that fails without the fix.
- Never put real tokens, API keys or personal paths in fixtures. `packages/core/test/vault-secrets.test.ts` shows how to build fake secrets that don't trip scanners.
- Tests must pass on all three OSes in CI. Use `path.join`, `process.execPath` instead of `/bin/sh` tools, and the `rmQuiet` helper for temp dirs on Windows.
