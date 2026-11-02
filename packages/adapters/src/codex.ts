// Codex CLI: ~/.codex/config.toml ([mcp_servers.*]), ~/.codex/AGENTS.md (rules),
// ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl (+ archived_sessions/), session_index.jsonl (thread names).
import { readdirSync } from "fs";
import { basename, join } from "path";
import type { AgentAdapter, ProcInfo, RunRequest, SessionEvent, SessionSummary, WiringStatus } from "@hifz/core";
import { type AdapterOpts, detectBin, makeCtx, mode, modeFlags, positional, spec, which } from "./base.ts";
import { matchAgent } from "./procs.ts";
import { FileCache, Summarizer, filterSessions } from "./summary.ts";
import { applyEdits, hasLegacyRules, hasRules, jsonEdit, lifecycleHooks, rulesInstall, rulesUninstall, tomlHasTable, tomlReplaceTable, tomlTable, type Edit } from "./wiring.ts";
import { clip, headLines, hookCommand, readJson, isRealPrompt, jsonlFrom, memTool, mtime, parse, readText, summarizeInput, tailLines, textOf, mapYield } from "./util.ts";

const cleanPrompt = (t: string) => t.replace(/<\/?image[^>]*>/g, "").replace(/\s+/g, " ").trim();
export const codexSessionId = (file: string) => basename(file, ".jsonl").replace(/^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-/, "");

/** One rollout line → events. `st` carries model + call_id → tool name across lines. */
export function codexLineEvents(e: any, st: { model?: string; names: Map<string, string> }, home = ""): SessionEvent[] {
  const pl = e?.payload, t: string = e?.timestamp ?? "";
  if (!pl) return [];
  if (e.type === "turn_context") { if (pl.model) st.model = pl.model; return []; }
  if (e.type !== "response_item") return [];
  switch (pl.type) {
    case "message": {
      const text = textOf(pl.content);
      if (pl.role === "user") { const c = cleanPrompt(text); return isRealPrompt(text) && c ? [{ t, type: "user", text: c }] : []; }
      if (pl.role === "assistant" && text.trim()) return [{ t, type: "assistant", text, ...(st.model ? { model: st.model } : {}) }];
      return [];
    }
    case "function_call": case "custom_tool_call": case "local_shell_call": {
      const name = pl.name ?? pl.type;
      if (pl.call_id) st.names.set(pl.call_id, name);
      return [{ t, type: "tool", name, input: summarizeInput(pl.arguments ?? pl.input ?? pl.action, home), isMem: memTool(name) !== null }];
    }
    case "function_call_output": case "custom_tool_call_output": case "local_shell_call_output": {
      const name = st.names.get(pl.call_id);
      const out = typeof pl.output === "string" ? pl.output : textOf(pl.output) || JSON.stringify(pl.output ?? "");
      return [{ t, type: "tool_result", ...(name ? { name } : {}), text: clip(out, 4000) }];
    }
  }
  return [];
}

const HOOK_RX = /\bhook codex-start\b/;

export function codexAdapter(o: AdapterOpts = {}): AgentAdapter {
  const ctx = makeCtx(o);
  const root = join(ctx.home, ".codex");
  const P = { config: join(root, "config.toml"), hooks: join(root, "hooks.json"), rules: join(root, "AGENTS.md"), sessions: join(root, "sessions"), archived: join(root, "archived_sessions"), index: join(root, "session_index.jsonl") };
  const permissionModes = [
    mode("default", "Default (config.toml sandbox + approval policy)", []),
    mode("plan", "Read-only sandbox", ["--sandbox", "read-only"]),
    mode("accept-edits", "Workspace-write sandbox", ["--sandbox", "workspace-write"]),
    mode("auto", "Bypass approvals and sandbox", ["--dangerously-bypass-approvals-and-sandbox"], true),
  ];

  function rollouts(sinceMs = 0): string[] {
    const out: string[] = [];
    const walk = (d: string, depth: number) => {
      let ents: string[] = [];
      try { ents = readdirSync(d); } catch { return; }
      for (const n of ents) {
        const p = join(d, n);
        if (n.startsWith("rollout-") && n.endsWith(".jsonl")) { if (mtime(p) >= sinceMs) out.push(p); }
        else if (depth < 3 && /^\d+$/.test(n)) walk(p, depth + 1);
      }
    };
    walk(P.sessions, 0);
    walk(P.archived, 3);
    return out.sort((a, b) => mtime(b) - mtime(a));
  }

  function threadNames(): Map<string, string> {
    const m = new Map<string, string>();
    for (const l of (readText(P.index) ?? "").split("\n")) { const e = parse(l); if (e?.id && e.thread_name) m.set(e.id, e.thread_name); }
    return m;
  }

  function headCwd(file: string): string {
    for (const l of headLines(file, 1 << 20)) {
      const e = parse(l);
      if ((e?.type === "session_meta" || e?.type === "turn_context") && e.payload?.cwd) return e.payload.cwd;
    }
    return "";
  }

  const summaries = new FileCache<SessionSummary>();
  function summarize(file: string, titles: Map<string, string>): SessionSummary {
    const s = summaries.get(file, () => {
      const sum = new Summarizer(), st = { names: new Map<string, string>() } as { model?: string; names: Map<string, string> };
      let cwd = "", id = codexSessionId(file), started = "";
      for (const l of jsonlFrom(file).lines) {
        const e = parse(l);
        if (e?.type === "session_meta") { cwd ||= e.payload?.cwd ?? ""; id = e.payload?.id ?? id; started ||= e.payload?.timestamp ?? ""; }
        if (e?.type === "turn_context" && !cwd) cwd = e.payload?.cwd ?? "";
        for (const ev of codexLineEvents(e, st, ctx.home)) sum.add(ev);
      }
      return sum.build("codex", id, cwd, ctx.scopeOf(cwd), { transcriptPath: file, ...(started ? { started } : {}) });
    });
    const title = titles.get(s.id);
    return title ? { ...s, title: clip(title, 120) } : s;
  }

  function tomlEdit(table: string | null, summary: string): Edit {
    const before = readText(P.config);
    const after = tomlReplaceTable(before ?? "", "mcp_servers.hifz", table);
    if (before === null && table === null) return { file: P.config, before, after: null, summary: "no config.toml" };
    return { file: P.config, before, after, summary: after === before ? "mcp_servers.hifz already up to date" : summary };
  }

  // SessionStart prints the project brief as additionalContext. Codex skips new/changed hooks until the user trusts them (/hooks).
  const hooksEdit = (mcpCommand: string[] | null): Edit => jsonEdit(P.hooks, (s) => lifecycleHooks(s, [
    { event: "SessionStart", command: mcpCommand ? hookCommand(mcpCommand, "codex-start") : null, matcher: "startup|resume|clear|compact", timeout: 15,
      extra: { statusMessage: "Loading hifz brief" } },
  ], HOOK_RX));

  return {
    id: "codex",
    label: "Codex",
    permissionModes,
    detect: () => detectBin(ctx, "codex", ["codex"], [P.config, P.rules, P.sessions]),
    async wiring(): Promise<WiringStatus> {
      const cfg = readText(P.config) ?? "", rules = readText(P.rules);
      const mcp = tomlHasTable(cfg, "mcp_servers.hifz");
      const details = [mcp ? `mcp: [mcp_servers.hifz] in ${P.config}` : `mcp: no [mcp_servers.hifz] in ${P.config}`];
      if (tomlHasTable(cfg, "mcp_servers.mem")) details.push("legacy mem MCP server still configured");
      if (hasLegacyRules(rules)) details.push(`legacy mem rules block in ${P.rules}`);
      const hooks = HOOK_RX.test(JSON.stringify(readJson(P.hooks)?.hooks?.SessionStart ?? []));
      details.push(hooks ? `hooks: SessionStart brief in ${P.hooks} (trust it once with /hooks in Codex)` : `hooks: no hifz SessionStart hook in ${P.hooks}`);
      details.push("capture: via transcript watcher");
      return { mcp, rules: hasRules(rules), hooks, details };
    },
    async install({ dryRun, mcpCommand }) {
      const [command, ...args] = mcpCommand;
      return applyEdits([tomlEdit(tomlTable("mcp_servers.hifz", { command, args }), "set [mcp_servers.hifz]"), rulesInstall(P.rules), hooksEdit(mcpCommand)], dryRun);
    },
    async uninstall({ dryRun }) {
      return applyEdits([tomlEdit(null, "remove [mcp_servers.hifz]"), rulesUninstall(P.rules), hooksEdit(null)], dryRun);
    },
    matchProcess: (p: ProcInfo) => matchAgent("codex", p),
    async liveInfo(p, cwd) {
      // TUI runs in its cwd; the app-server daemon hosts many threads, so take the newest thread overall for it
      const daemon = /app-server/.test(p.args);
      const recent = rollouts(Date.now() - 2 * 864e5).slice(0, 40);
      const file = recent.find((f) => daemon || headCwd(f) === cwd);
      if (!file) return {};
      let lastTool = "", lastToolAt = "", lastPrompt = "", model = "", memCalls = 0;
      const lines = tailLines(file, 1 << 20);
      for (let i = lines.length - 1; i >= 0; i--) {
        const e = parse(lines[i]), pl = e?.payload;
        if (!pl) continue;
        if (pl.type === "function_call" || pl.type === "custom_tool_call") {
          if (memTool(pl.name) !== null) memCalls++;
          if (!lastTool) { lastTool = `${pl.name}: ${summarizeInput(pl.arguments ?? pl.input, ctx.home)}`; lastToolAt = e.timestamp ?? ""; }
        }
        if (!lastPrompt && pl.type === "message" && pl.role === "user") { const t = textOf(pl.content); if (isRealPrompt(t)) lastPrompt = clip(cleanPrompt(t), 220); }
        if (!model && e.type === "turn_context") model = pl.model ?? "";
      }
      return { sessionId: codexSessionId(file), transcriptPath: file, ...(model ? { model } : {}), ...(lastPrompt ? { lastPrompt } : {}), ...(lastTool ? { lastTool, lastToolAt } : {}), memCalls };
    },
    async sessions(opts) {
      const titles = threadNames(), limit = opts.limit ?? 50;
      let files = rollouts(opts.since ? Date.parse(opts.since) : 0);
      if (opts.cwd) files = files.filter((f) => headCwd(f) === opts.cwd);
      return filterSessions(await mapYield(files.slice(0, limit * 2), (f) => summarize(f, titles)), opts);
    },
    async transcript(s, opts) {
      const file = s.transcriptPath ?? rollouts().find((f) => codexSessionId(f) === s.id);
      if (!file) return { events: [], nextByte: opts?.fromByte ?? 0 };
      const { lines, next } = jsonlFrom(file, opts?.fromByte ?? 0);
      const st = { names: new Map<string, string>() } as { model?: string; names: Map<string, string> }, events: SessionEvent[] = [];
      for (const l of lines) events.push(...codexLineEvents(parse(l), st, ctx.home));
      return { events, nextByte: next };
    },
    launch(req: RunRequest, env) {
      const bin = ctx.bins.codex ?? which(ctx, ["codex"]) ?? "codex";
      const args = [...modeFlags("codex", permissionModes, req.mode), ...(req.model ? ["-m", req.model] : [])];
      // exec reads the prompt from stdin when no positional prompt is given
      if (req.headless) return spec(req, bin, ["exec", "--json", "--skip-git-repo-check", "-C", req.cwd, ...args], env, req.prompt);
      return spec(req, bin, ["-C", req.cwd, ...args, ...(req.prompt ? positional(req.prompt) : [])], env);
    },
  };
}
