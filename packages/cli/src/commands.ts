// `hifz` commands. Thin client: talks to the daemon, falls back to in-process core where that makes sense.
import { appendFileSync, existsSync, readFileSync, statSync, unlinkSync } from "fs";
import { homedir } from "os";
import { basename, join, resolve } from "path";
import { GLOBAL_PROJECT, HifzError, slugName } from "@hifz/core";
import type { AskEvent, Kind, PermissionMode, Status } from "@hifz/core";
import { HifzClient, MODEL_TASKS, startDaemon, VERSION, type ModelTask } from "@hifz/daemon";
import {
  agentLines, chunkText, clip, closeText, connectBackend, hifzHome, hitsText, memoryLine, memoryText, runLine, runMcpServer, writeText,
  type Backend,
} from "@hifz/mcp";
import { optNum, optStr, parseArgs, UsageError, type ArgSpec, type Parsed } from "./args.ts";
import { factories as defaultFactories, selfArgv, type Factories } from "./factories.ts";
import { autospawnEnabled, spawnDaemon } from "./spawn.ts";
import { hookStart, hookStop, START_AGENTS, type StartAgent } from "./hooks.ts";
import { printSnippet, setup } from "./setup.ts";
import { claudeMemoryFiles, collectClaude, collectJson, collectRules, countNotes, GLOBAL_RULE_FILES, notesProjectToml, projectRuleFiles,
  type Candidate } from "./importers.ts";
import { autostartOff, autostartOn, autostartStatus, supervised } from "./autostart.ts";

export interface Io {
  out(s: string): void;
  err(s: string): void;
  stdin(): Promise<string>;
  env: Record<string, string | undefined>;
  cwd: string;
  factories?: Factories;
  until?: Promise<unknown>; // `daemon start` runs until this resolves (default: SIGINT/SIGTERM)
  isTTY?: boolean; // interactive terminal: `init` asks instead of dry-running
  ask?(question: string): Promise<string>;
}

interface Cmd { usage: string; spec?: ArgSpec; run(p: Parsed, x: Ctx): Promise<number | void> }
interface Ctx { io: Io; home: string; f: Factories; backend(): Promise<Backend> }

const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };

const autospawn = (x: Ctx) => autospawnEnabled(x.io.env) ? () => x.f.spawnDaemon(x.home, x.io.env) : undefined;

const say = (x: Ctx, s: string) => x.io.out(s.endsWith("\n") ? s : s + "\n");

async function stopDaemon(home: string): Promise<string> {
  const info = HifzClient.readInfo(home);
  if (!info) return "hifz daemon: not running";
  // ask over the API first (works on Windows, where SIGTERM is a hard kill that leaves daemon.json behind)
  const live = await HifzClient.connect(home);
  let asked = false;
  if (live) { try { await live.shutdown(); asked = true; } catch {} }
  if (!asked) try { process.kill(info.pid, "SIGTERM"); } catch {
    try { unlinkSync(join(home, "daemon.json")); } catch {}
    return "hifz daemon: not running (removed stale daemon.json)";
  }
  for (let i = 0; i < 100 && existsSync(join(home, "daemon.json")); i++) {
    await Bun.sleep(100);
    if (!pidAlive(info.pid)) { try { unlinkSync(join(home, "daemon.json")); } catch {} } // killed without cleanup
  }
  return existsSync(join(home, "daemon.json")) ? `hifz daemon: sent SIGTERM to ${info.pid}, still shutting down` : "hifz daemon: stopped";
}
const need = (v: string | undefined, usage: string): string => { if (!v) throw new UsageError(usage); return v; };

async function daemonClient(x: Ctx, what: string): Promise<HifzClient> {
  const c = (await HifzClient.connect(x.home)) ?? (autospawnEnabled(x.io.env) ? await x.f.spawnDaemon(x.home, x.io.env) : null);
  if (!c) throw new HifzError("unavailable", `${what} needs the hifz daemon (start it: hifz daemon start)`);
  return c;
}

function renderAsk(x: Ctx, evs: AsyncIterable<AskEvent>) {
  return (async () => {
    let wrote = false, cites: string[] = [];
    for await (const e of evs) {
      if (e.type === "status" || e.type === "tool") x.io.err(`· ${e.type === "status" ? e.text : `${e.name} ${clip(e.input, 80)}`}\n`);
      else if (e.type === "delta") { x.io.out(e.text); wrote = true; }
      else if (e.type === "citations") cites = e.ids;
      else if (e.type === "done" && !wrote) { x.io.out(e.text); wrote = true; }
      else if (e.type === "error") throw new HifzError("unavailable", e.error);
    }
    x.io.out("\n" + (cites.length ? `cited: ${cites.join(" ")}\n` : ""));
  })();
}

const COMMANDS: Record<string, Cmd> = {
  daemon: {
    usage: "hifz daemon start [--port N] [--detach] | stop | status | autostart [on|off] [--apply]   (optional login autostart: launchd / systemd --user / Task Scheduler; the daemon also starts on first use)",
    spec: { str: ["port"], bool: ["detach", "apply"] },
    async run(p, x) {
      const sub = p._[0];
      if (sub === "autostart") {
        const what = p._[1], apply = p.flags.apply === true;
        if (!what) return void say(x, autostartStatus());
        if (what === "off") return void say(x, autostartOff(apply));
        if (what !== "on") throw new UsageError(this.usage);
        return void say(x, autostartOn({ argv: [...selfArgv(), "daemon", "start"], home: x.home, path: x.io.env.PATH ?? x.io.env.Path ?? "/usr/bin:/bin", apply }));
      }
      if (sub === "status") {
        const c = await HifzClient.connect(x.home);
        if (!c) { say(x, "hifz daemon: not running"); return 1; }
        const h = await c.health(), info = HifzClient.readInfo(x.home)!;
        say(x, `hifz daemon: running ${c.url} pid ${info.pid} v${h.version} up ${Math.round(h.uptimeMs / 1000)}s — ${h.counts.memories} memories, ${h.counts.docs} docs, ${h.counts.chunks} chunks`);
        return 0;
      }
      if (sub === "stop") { say(x, await stopDaemon(x.home)); return 0; }
      if (sub !== "start") throw new UsageError(this.usage);
      const running = await HifzClient.connect(x.home);
      if (running) { say(x, `hifz daemon: already running at ${running.url}`); return supervised(x.io.env) ? 0 : 1; }
      const port = optNum(p, "port");
      if (p.flags.detach) {
        const r = await spawnDaemon({ home: x.home, env: x.io.env, ...(port != null ? { port } : {}) });
        if (r.client) { say(x, `hifz daemon: started ${r.client.url} (${r.pid ? `pid ${r.pid}, ` : ""}log ${r.log})`); return 0; }
        x.io.err(`hifz daemon: did not come up; see ${r.log}\n`);
        return 1;
      }
      const core = await x.f.openCore(x.home);
      let stopRequested!: () => void;
      const shutdown = new Promise<void>((r) => (stopRequested = r));
      try {
        const adapters = await x.f.adapters();
        const brains = await x.f.brains(core);
        const capture = await x.f.capture({ core, brains, adapters });
        const d = await startDaemon({ home: x.home, ...(port != null ? { port } : {}), core, adapters, brains, capture,
          embedder: x.f.embedder(core), scanProcesses: () => x.f.scanProcesses(), mcpCommand: x.f.mcpCommand(), onShutdown: () => stopRequested() });
        say(x, `hifz daemon: listening on ${d.url} (pid ${process.pid})`);
        await Promise.race([shutdown, x.io.until ?? new Promise<void>((r) => { process.once("SIGINT", r); process.once("SIGTERM", r); process.once("SIGBREAK" as NodeJS.Signals, r); })]);
        await d.stop();
        say(x, "hifz daemon: stopped");
      } finally { core.shutdown(); }
    },
  },

  mcp: {
    usage: "hifz mcp   (stdio MCP server for agents)",
    async run(_p, x) {
      await runMcpServer({ home: x.home, env: x.io.env, openCore: () => x.f.openCore(x.home), spawnDaemon: autospawn(x) });
    },
  },

  search: {
    usage: "hifz search <query> [--project p] [--area a] [--kind k] [--limit n] [--mode keyword|hybrid] [--no-docs]",
    spec: { str: ["project", "area", "kind", "limit", "mode"], bool: ["docs"] },
    async run(p, x) {
      const q = need(p._.join(" ").trim(), this.usage);
      const mode = optStr(p, "mode");
      if (mode && mode !== "keyword" && mode !== "hybrid") throw new UsageError("--mode keyword|hybrid");
      const hits = await (await x.backend()).search(q, { project: optStr(p, "project"), area: optStr(p, "area"), kind: optStr(p, "kind") as Kind | undefined,
        limit: optNum(p, "limit") ?? 10, mode: mode as "keyword" | "hybrid" | undefined, docs: p.flags.docs === false ? false : undefined, cwd: x.io.cwd });
      say(x, hitsText(hits));
    },
  },

  ask: {
    usage: "hifz ask <question> [--project p]",
    spec: { str: ["project"] },
    async run(p, x) {
      const q = need(p._.join(" ").trim(), this.usage), project = optStr(p, "project");
      const c = await HifzClient.connect(x.home);
      if (c) return void await renderAsk(x, c.ask({ q, ...(project ? { project } : { cwd: x.io.cwd }) }));
      const core = await x.f.openCore(x.home);
      try {
        const brains = await x.f.brains(core), choice = brains.choice("search"), brain = brains.get(choice.provider);
        if (!brain) throw new HifzError("bad_input", choice.provider === "auto"
          ? "no LLM available: install the claude or opencode CLI, or set [models.search] in config.toml"
          : `search model provider '${choice.provider}' not configured`);
        await renderAsk(x, brain.ask({ q, model: choice.model, ...(project ? { project } : {}) },
          { core, mcpCommand: x.f.mcpCommand(), here: project ? { project, area: "" } : core.scopeOf(x.io.cwd) }));
      } finally { core.shutdown(); }
    },
  },

  get: {
    usage: "hifz get <m12|c345> [around]",
    async run(p, x) {
      const id = need(p._[0], this.usage), b = await x.backend();
      if (/^c\d+$/.test(id)) { const around = Math.min(+(p._[1] ?? 0) || 0, 3); return void say(x, chunkText(await b.chunk(id, around), around)); }
      if (!/^m[0-9a-z]+$/.test(id)) throw new UsageError("id: m12 | c345");
      say(x, memoryText(await b.memory(id)));
    },
  },

  write: {
    usage: "hifz write --kind <kind> [--key k] [--project p] [--area a] [--tags t1,t2] <body>",
    spec: { str: ["kind", "key", "project", "area", "tags"] },
    async run(p, x) {
      const kind = need(optStr(p, "kind"), this.usage) as Kind, body = need(p._.join(" ").trim(), this.usage);
      const r = await (await x.backend()).write({
        kind, body, key: optStr(p, "key"), project: optStr(p, "project"), area: optStr(p, "area"), tags: optStr(p, "tags"),
        source: { agent: x.io.env.HIFZ_AGENT || "cli", via: "cli" },
      }, x.io.cwd);
      say(x, writeText(r));
    },
  },

  close: {
    usage: "hifz close <id> <done|superseded|deleted|active>",
    async run(p, x) {
      const [id, status] = p._;
      if (!id || !status) throw new UsageError(this.usage);
      say(x, closeText(await (await x.backend()).close(id, status as Status)));
    },
  },

  list: {
    usage: "hifz list [--project p] [--kind k] [--status active|superseded|done|deleted] [--limit n]",
    spec: { str: ["project", "kind", "status", "limit"] },
    async run(p, x) {
      const ms = await (await x.backend()).memories({ project: optStr(p, "project"), kind: optStr(p, "kind") as Kind | undefined,
        status: (optStr(p, "status") ?? "active") as Status, limit: optNum(p, "limit") });
      say(x, ms.map((m) => memoryLine(m)).join("\n") || "no memories");
    },
  },

  brief: {
    usage: "hifz brief [dir]",
    async run(p, x) { say(x, (await (await x.backend()).brief({ cwd: resolve(x.io.cwd, p._[0] ?? ".") })).text); },
  },

  reindex: {
    usage: "hifz reindex [project] [--full]",
    spec: { bool: ["full"] },
    async run(p, x) {
      const r = await (await x.backend()).reindex({ ...(p._[0] ? { project: p._[0] } : {}), ...(p.flags.full ? { full: true } : {}) });
      say(x, `seen ${r.seen} changed ${r.changed} removed ${r.removed} memories ${r.memories} embedded ${r.embedded} (${r.ms} ms)`);
    },
  },

  import: {
    usage: "hifz import [claude | rules [file] | json <file> | markdown <dir>] [--yes] [--dry-run] [--project p] [--name n]   (bring existing memory into hifz)",
    spec: { str: ["project", "name"], bool: ["yes", "dry-run"] },
    async run(p, x) { return importCommand(p, x); },
  },

  migrate: {
    usage: "hifz migrate --from <legacy mem.db> [--dry-run]",
    spec: { str: ["from"], bool: ["dry-run"] },
    async run(p, x) {
      const from = resolve(x.io.cwd, need(optStr(p, "from"), this.usage));
      if (!existsSync(from)) throw new HifzError("bad_input", `${from} not found`);
      const dryRun = p.flags["dry-run"] === true;
      if (!dryRun && (await HifzClient.connect(x.home))) throw new HifzError("conflict", "stop the daemon first (hifz daemon stop): migrate writes the vault directly");
      const core = await x.f.openCore(x.home);
      try {
        const r = await x.f.migrate({ from, dryRun, core });
        say(x, typeof r === "string" ? r : JSON.stringify(r, null, 2));
      } finally { core.shutdown(); }
    },
  },

  agents: {
    usage: "hifz agents   (installed agents, wiring, live sessions)",
    async run(_p, x) {
      const c = await HifzClient.connect(x.home);
      if (c) return void say(x, agentLines(await c.agents(true)));
      const list = await Promise.all((await x.f.adapters()).map(async (a) => {
        const [d, wiring] = await Promise.all([a.detect(), a.wiring().catch(() => ({ mcp: false, rules: false, hooks: null, details: [] }))]);
        return { id: a.id, label: a.label, installed: d.installed, version: d.version, wiring, live: [], permissionModes: a.permissionModes };
      }));
      say(x, agentLines(list) + "\n(daemon not running: no live sessions)");
    },
  },

  run: {
    usage: "hifz run <agent> \"<prompt>\" [--mode default|plan|accept-edits|auto] [--headless] [--model m] [--cwd dir]",
    spec: { str: ["mode", "model", "cwd"], bool: ["headless"] },
    async run(p, x) {
      const [agent, ...rest] = p._;
      const prompt = rest.join(" ");
      if (!agent || !prompt) throw new UsageError(this.usage);
      const mode = optStr(p, "mode") as PermissionMode | undefined;
      if (mode && !["default", "plan", "accept-edits", "auto"].includes(mode)) throw new UsageError("--mode default|plan|accept-edits|auto");
      const c = await daemonClient(x, "hifz run");
      let r = await c.createRun({
        agent: agent as any, prompt, cwd: resolve(x.io.cwd, optStr(p, "cwd") ?? "."), headless: p.flags.headless === true,
        requestedBy: x.io.env.HIFZ_AGENT || "cli", requesterCwd: x.io.cwd,
        ...(mode ? { mode } : {}), ...(optStr(p, "model") ? { model: optStr(p, "model") } : {}),
        ...(x.io.env.HIFZ_RUN_PARENT ? { parentRunId: x.io.env.HIFZ_RUN_PARENT } : {}),
      });
      x.io.err(runLine(r) + "\n");
      if (r.status === "pending_approval") { x.io.err("awaiting approval in the hifz app\n"); return 0; }
      if (!r.req.headless) { x.io.err("opens in a hifz app terminal\n"); return 0; }
      let off = 0;
      for (;;) {
        const o = await c.runOutput(r.id, off);
        if (o.text) x.io.out(o.text);
        off = o.offset;
        if (o.done) break;
        if (!o.text) await Bun.sleep(300);
      }
      r = await c.run(r.id);
      x.io.err(runLine(r) + "\n");
      return r.status === "exited" ? 0 : r.exitCode || 1;
    },
  },

  inbox: {
    usage: "hifz inbox [accept <id> | reject <id>]",
    async run(p, x) {
      const [sub, id] = p._, b = await x.backend();
      if (sub === "accept") return void say(x, writeText(await b.acceptInbox(need(id, this.usage))));
      if (sub === "reject") { await b.rejectInbox(need(id, this.usage)); return void say(x, `${id} rejected`); }
      if (sub) throw new UsageError(this.usage);
      const items = await b.inbox();
      say(x, items.map((i) => `${i.id} ${i.confidence.toFixed(2)} ${i.candidate.kind}${i.candidate.key ? ":" + i.candidate.key : ""} ${clip(i.candidate.body, 140)}` +
        ` — ${i.session.agent}${i.supersedesHint ? ` (replaces ${i.supersedesHint})` : ""}`).join("\n") || "inbox empty");
    },
  },

  models: {
    usage: "hifz models [set <search|capture|embed> <provider> <model>]",
    async run(p, x) {
      const [sub, task, provider, model] = p._;
      if (sub && sub !== "set") throw new UsageError(this.usage);
      if (sub === "set" && (!MODEL_TASKS.includes(task as ModelTask) || !provider || !model)) throw new UsageError(this.usage);
      const c = await HifzClient.connect(x.home);
      if (sub === "set") {
        if (c) { const r = await c.setModel(task as ModelTask, { provider, model }); return void say(x, `${task}: ${r.provider}/${r.model}`); }
        const core = await x.f.openCore(x.home);
        try {
          const brains = await x.f.brains(core);
          if (!brains.get(provider)) throw new HifzError("bad_input", `unknown provider '${provider}'`);
          brains.setChoice(task as ModelTask, { provider, model });
          return void say(x, `${task}: ${provider}/${model}`);
        } finally { core.shutdown(); }
      }
      let data: { providers: { id: string; kind: string; available: boolean; models: { id: string }[]; error?: string }[]; tasks: Record<string, { provider: string; model: string }> };
      if (c) data = await c.models();
      else {
        const core = await x.f.openCore(x.home);
        try {
          const brains = await x.f.brains(core);
          data = {
            providers: await Promise.all(brains.list().map((b) => b.info().catch((e: any) => ({ id: b.id, kind: b.kind, available: false, models: [], error: String(e?.message ?? e) })))),
            tasks: Object.fromEntries(MODEL_TASKS.map((t) => [t, brains.choice(t)])),
          };
        } finally { core.shutdown(); }
      }
      const lines = MODEL_TASKS.map((t) => `${t}: ${data.tasks[t]?.provider}/${data.tasks[t]?.model}`);
      for (const pr of data.providers)
        lines.push(`${pr.id} (${pr.kind}) ${pr.available ? "available" : "unavailable" + (pr.error ? ": " + clip(pr.error, 80) : "")}` +
          (pr.models.length ? " — " + pr.models.map((m) => m.id).slice(0, 12).join(", ") : ""));
      say(x, lines.join("\n"));
    },
  },

  init: {
    usage: "hifz init [--yes] [--dry-run] [--agents a,b] [--uninstall] [--print mcp|toml|rules]   (wire hifz into your agents: MCP + rules + session brief)",
    spec: { str: ["agents", "print"], bool: ["yes", "apply", "dry-run", "uninstall"] },
    async run(p, x) {
      const what = optStr(p, "print");
      if (what !== undefined) {
        const s = printSnippet(what, x.f.mcpCommand());
        if (s === null) throw new UsageError("--print takes mcp, toml or rules");
        return void x.io.out(s);
      }
      const agents = optStr(p, "agents")?.split(",").map((a) => a.trim()).filter(Boolean);
      return setup({ apply: p.flags.yes === true || p.flags.apply === true, dryRun: p.flags["dry-run"] === true, uninstall: p.flags.uninstall === true,
        userHome: userHome(x.io.env), ...(agents?.length ? { agents } : {}) }, { out: x.io.out, isTTY: x.io.isTTY ?? false, ask: x.io.ask ?? (async () => "") }, x.f, x.home);
    },
  },

  hook: {
    usage: "hifz hook <claude|codex|gemini|cursor|opencode>-start [--cwd dir] | claude-stop   (agent lifecycle hooks; JSON on stdin)",
    spec: { str: ["cwd"] },
    async run(p, x) {
      const sub = p._[0] ?? "", m = /^(\w+)-start$/.exec(sub);
      const agent = m && (START_AGENTS as readonly string[]).includes(m[1]!) ? (m[1] as StartAgent) : null;
      if (!agent && sub !== "claude-stop") throw new UsageError(this.usage);
      const dirFlag = optStr(p, "cwd");
      const stdin = dirFlag ? "" : await x.io.stdin().catch(() => "");
      const cwd = dirFlag ? resolve(x.io.cwd, dirFlag) : x.io.cwd;
      const out = agent ? await hookStart(stdin, cwd, x.backend, agent) : await hookStop(stdin, cwd, x.home, x.backend);
      if (out) x.io.out(out);
    },
  },
};

export const HELP = "hifz — local-first memory + control room for coding agents\n\ncommands:\n" +
  Object.values(COMMANDS).map((c) => "  " + c.usage).join("\n") + "\n\nhifz <command> --help for details. Data home: $HIFZ_HOME (default ~/.hifz). The daemon starts on first use; HIFZ_AUTOSPAWN=0 disables that.";

export function defaultIo(): Io {
  return {
    out: (s) => { process.stdout.write(s); },
    err: (s) => { process.stderr.write(s); },
    stdin: () => Bun.stdin.text(),
    env: process.env,
    cwd: process.cwd(),
    isTTY: !!(process.stdin.isTTY && process.stdout.isTTY),
    ask: async (q) => {
      process.stdout.write(q);
      for await (const l of console) return l; // one line from stdin
      return "";
    },
  };
}

export async function main(argv: string[], io: Io = defaultIo()): Promise<number> {
  const [name, ...rest] = argv;
  if (!name || name === "--help" || name === "-h" || name === "help") {
    const c = rest[0] && COMMANDS[rest[0]];
    io.out((c ? c.usage : HELP) + "\n");
    return 0;
  }
  if (name === "--version" || name === "-v") { io.out(`hifz ${VERSION}\n`); return 0; }
  const cmd = COMMANDS[name === "setup" ? "init" : name];
  if (!cmd) { io.err(`hifz: unknown command '${name}'\n${HELP}\n`); return 2; }
  const home = hifzHome(io.env), f = io.factories ?? defaultFactories;
  let backend: Promise<Backend> | null = null;
  const x: Ctx = {
    io, home, f,
    backend: () => (backend ??= connectBackend({ home, openCore: () => f.openCore(home), spawnDaemon: autospawn(x) })),
  };
  try {
    const p = parseArgs(rest, cmd.spec);
    if (p.flags.help) { io.out(cmd.usage + "\n"); return 0; }
    return (await cmd.run(p, x)) ?? 0;
  } catch (e: any) {
    if (e instanceof UsageError) { io.err(`hifz ${name}: ${e.message}\nusage: ${cmd.usage}\n`); return 2; }
    io.err(`hifz ${name}: ${e?.message ?? e}\n`);
    return 1;
  } finally {
    // a fallback core opened for this command is ours to close
    if (backend) { const b = await (backend as Promise<Backend>).catch(() => null); b?.core?.shutdown(); }
  }
}

// ---------- import ----------
const userHome = (env: Record<string, string | undefined>) => env.HOME || env.USERPROFILE || homedir();
const short = (s: string, n = 90) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

async function confirm(x: Ctx, p: Parsed, q: string): Promise<boolean> {
  if (p.flags.yes === true) return true;
  if (p.flags["dry-run"] === true || !x.io.isTTY || !x.io.ask) return false;
  return /^(y|yes)?$/i.test((await x.io.ask(q)).trim());
}

async function importCommand(p: Parsed, x: Ctx): Promise<number> {
  const [src, arg] = p._, home = userHome(x.io.env);
  if (!src) {
    const claude = claudeMemoryFiles(home).length, globals = GLOBAL_RULE_FILES(home).filter((f) => existsSync(f)).length;
    const local = projectRuleFiles(x.io.cwd).length;
    say(x, ["sources:",
      `  claude          Claude Code auto-memory${claude ? ` (${claude} files found)` : " (none found)"}`,
      `  rules [file]    instructions in agent rule files${globals + local ? ` (${globals} global${local ? `, ${local} in this folder` : ""})` : " (none found)"}`,
      "  json <file>     a mem0 export, or any JSON / JSONL list of memories",
      "  markdown <dir>  a notes folder (Obsidian vault, Notion export): searchable in place, nothing copied",
      "",
      "hifz import <source> previews what would change; --yes writes it."].join("\n"));
    return 0;
  }
  if (src === "markdown" || src === "obsidian" || src === "notion") return importNotes(p, x, need(arg, "hifz import markdown <dir>"));

  const b = await x.backend();
  let cands: Candidate[];
  if (src === "claude") cands = collectClaude(home);
  else if (src === "rules") {
    const files: { file: string; project: string }[] = [];
    if (arg) {
      const file = resolve(x.io.cwd, arg);
      if (!existsSync(file)) throw new HifzError("bad_input", `${file} not found`);
      files.push({ file, project: optStr(p, "project") ?? ((await b.scope(join(file, ".."))).project || GLOBAL_PROJECT) });
    } else {
      for (const file of GLOBAL_RULE_FILES(home)) if (existsSync(file)) files.push({ file, project: GLOBAL_PROJECT });
      const here = (await b.scope(x.io.cwd)).project;
      if (here) for (const file of projectRuleFiles(x.io.cwd)) files.push({ file, project: here });
    }
    cands = collectRules(files);
  } else if (src === "json" || src === "mem0") {
    const file = resolve(x.io.cwd, need(arg, "hifz import json <file>"));
    if (!existsSync(file)) throw new HifzError("bad_input", `${file} not found`);
    cands = collectJson(file, optStr(p, "project"));
  } else throw new UsageError(COMMANDS.import!.usage);

  const existing = await b.memories({ status: "active", limit: 5000 });
  const have = new Set(existing.map((m) => `${m.key}\u0000${m.body.trim()}`));
  const fresh = cands.filter((c) => !have.has(`${c.key}\u0000${c.body.trim()}`));
  const projOf = new Map<string, string>();
  // preview without side effects; unknown repos show as "+name" and become projects when written
  for (const c of fresh) if (c.cwd && !projOf.has(c.cwd)) projOf.set(c.cwd, (await b.scope(c.cwd, { register: false })).project || `+${slugName(basename(c.cwd))}`);
  const where = (c: Candidate) => c.project ?? (c.cwd ? projOf.get(c.cwd)! : GLOBAL_PROJECT);

  for (const c of fresh.slice(0, 40)) say(x, `  + ${c.kind.padEnd(10)} ${where(c).padEnd(16)} ${short(c.body)}`);
  if (fresh.length > 40) say(x, `  … and ${fresh.length - 40} more`);
  say(x, `${src}: ${fresh.length} new, ${cands.length - fresh.length} already in hifz`);
  if (!fresh.length) return 0;
  if (!(await confirm(x, p, `Import ${fresh.length} memories? [Y/n] `))) { say(x, "dry run: nothing written. Re-run with --yes to import."); return 0; }

  let n = 0;
  for (const c of fresh) {
    const project = c.project ?? (c.cwd && !projOf.get(c.cwd)!.startsWith("+") ? projOf.get(c.cwd) : undefined);
    await b.write({ kind: c.kind, body: c.body, key: c.key, tags: c.tags, source: { agent: "import", via: "cli" }, ...(project ? { project } : {}) }, c.cwd);
    n++;
  }
  say(x, `imported ${n} memories (tagged "imported"; hifz list --kind ${fresh[0]!.kind} to review, hifz close <id> deleted to drop one)`);
  return 0;
}

async function importNotes(p: Parsed, x: Ctx, dirArg: string): Promise<number> {
  const dir = resolve(x.io.cwd, dirArg);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new HifzError("bad_input", `${dir} is not a folder`);
  const name = slugName(optStr(p, "name") ?? basename(dir));
  if (!name) throw new HifzError("bad_input", "pick a project name with --name");
  const cfgFile = join(x.home, "config.toml");
  const cfg = existsSync(cfgFile) ? readFileSync(cfgFile, "utf8") : "";
  if (new RegExp(`^\\[projects\\.${name}\\]`, "m").test(cfg)) { say(x, `project ${name} is already in ${cfgFile}`); return 0; }
  const notes = countNotes(dir);
  say(x, `would add project ${name} → ${dir} (${notes} notes, indexed in place; your files are not copied or changed)`);
  if (!(await confirm(x, p, "Add it? [Y/n] "))) { say(x, "dry run: nothing written. Re-run with --yes to add it."); return 0; }
  appendFileSync(cfgFile, notesProjectToml(name, dir));
  if (HifzClient.readInfo(x.home)) say(x, (await stopDaemon(x.home)).replace("stopped", "restarting to load the new project"));
  const r = await (await x.backend()).reindex({ project: name });
  say(x, `added ${name}: ${r.seen} files indexed. Agents can now find these notes with hifz_search.`);
  return 0;
}
