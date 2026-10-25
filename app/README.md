# hifz app — Mission Control

Tauri v2 + Vite + React + TypeScript desktop app for hifz: live agent cards, memory radar,
embedded terminals, cross-agent timeline, ⌘K ask/search, inbox and settings.

## Dev

```sh
cd app
bun install          # app/ is not a root workspace
bun run tauri dev    # starts Vite on 127.0.0.1:1420 and the Tauri shell
```

- `bun run dev` alone serves the UI in a browser at http://127.0.0.1:1420 — always on the
  seeded **mock data layer** (no PTYs; terminals show a mock transcript).
- Inside Tauri the app reads `$HIFZ_HOME/daemon.json` (default `~/.hifz/daemon.json`, read-only,
  never created) via the `daemon_info` command. If it is missing or the daemon doesn't answer
  `/v1/health`, the app falls back to mock data and shows a `mock · retry` badge in the header.
  Append `?mock` to the URL to force mock mode.
- `bun run build` = `tsc --noEmit` + `vite build` into `dist/`. `cd src-tauri && cargo check`
  checks the Rust side. Bundling (`bun run tauri build`) needs signing setup and is not part of CI yet.

## How it talks to the daemon

The daemon sends no CORS headers, so HTTP goes through Rust commands (`daemon_http`, and
`daemon_ask` which streams SSE `data:` payloads over a Tauri channel). Only `/v1/*` paths on
`127.0.0.1:<port>` are reachable; the token never leaves Rust for HTTP. The event stream is a
direct WebSocket to `ws://127.0.0.1:<port>/v1/events?token=…`. The CSP only allows
`ipc:` plus `http://127.0.0.1:*` / `ws://127.0.0.1:*`.

## Rust commands (src-tauri)

| command | purpose |
|---|---|
| `daemon_info()` | `{port, token, pid, version}` or `null` |
| `daemon_http(method, path, body?)` | proxied request → `{status, body}` |
| `daemon_ask(body, onEvent)` | `POST /v1/ask`, one channel message per SSE event |
| `pty_spawn(cmd, args, cwd?, env?, cols?, rows?, runId?)` → id | spawns in a PTY (portable-pty); with `runId` it POSTs `/v1/runs/:id/attach {terminalId, pid}` |
| `pty_write(id, data)` · `pty_resize(id, cols, rows)` · `pty_kill(id)` | |
| `popout_ghostty(cmd, args, cwd?)` | `open -na Ghostty.app --args --working-directory=<cwd> -e <cmd> <args…>` (macOS: the `ghostty` CLI can't open windows) |

Events: `pty:output {id, data}` and `pty:exit {id, code}`. Also: tray icon (Show / Quit),
global `⌥Space` show/hide, and an app menu without ⌘W so terminal tabs can use ⌘T/⌘W.
All app commands are deny-by-default (declared in `build.rs`) and allowed only for the main
window in `capabilities/default.json`.

## Keys

`?` in the app shows the full sheet. Single-letter keys are ignored while a field or the terminal
has focus (the terminal gets them); ⌘ combos (⌘K, ⌘1–9, ⌘T, ⌘W, ⌘I, ⌘., ⌘⏎, ⌘,) work everywhere.

## Layout

```
src/api/        client.ts (typed Api + live impl), mock.ts (seeded fake daemon), tauri.ts (invoke/PTY wrappers)
src/types.ts    mirror of packages/core/src/types.ts + app-only types
src/store.tsx   data + event stream
src/keys.ts     keymap + useKeys
src/components/ Radar, AgentCards, Terminals, Timeline, Overlay (⌘K / ask), Inbox, Settings, Graph, …
src-tauri/      Rust shell
```
