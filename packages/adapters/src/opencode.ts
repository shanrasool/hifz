// opencode: ~/.config/opencode/opencode.json ("mcp"), ~/.config/opencode/AGENTS.md (rules),
// ~/.local/share/opencode/opencode.db (SQLite: session / message / part, JSON in `data`). Opened read-only.
import type { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { join } from "path";
import type { AgentAdapter, LiveSession, ProcInfo, RunRequest, SessionEvent, SessionSummary, WiringStatus } from "@hifz/core";
import { type AdapterOpts, detectBin, makeCtx, mode, modeFlags, positional, spec, which } from "./base.ts";
import { matchAgent } from "./procs.ts";
import { filterSessions } from "./summary.ts";
import { applyEdits, deleteEntry, hasLegacyRules, hasRules, jsonEdit, ownedFile, rulesInstall, rulesUninstall, setEntry } from "./wiring.ts";
import { clip, iso, memTool, openRo, parse, readJson, readText, summarizeInput, writtenId, mapYield } from "./util.ts";

const modelOf = (m: any): string => {
  const j = typeof m === "string" ? parse(m) ?? m : m;
  if (!j) return "";
  if (typeof j === "string") return j;
  const id = j.id ?? j.modelID, pr = j.providerID;
  return id ? (pr ? `${pr}/${id}` : id) : "";
};

/** Part rows (with their message JSON) → events. Returns how many rows are final (safe to skip next time). */
export function opencodeEvents(rows: { msg: string; data: string; t: number; u?: number }[], home = "", now = Date.now()): { events: SessionEvent[]; done: number } {
  const events: SessionEvent[] = [];
  let done = 0;
  for (const r of rows) {
    const m = parse(r.msg) ?? {}, p = parse(r.data) ?? {};
    const t = iso(p.time?.start ?? r.t);
    // in-flight = message not completed and part touched recently (an aborted run leaves parts pending forever)
    const live = !m.time?.completed && !m.error && now - (r.u ?? r.t) < 10 * 60e3;
    if (p.type === "text" && !p.synthetic && !p.ignored && p.text?.trim()) {
      if (m.role === "assistant" && !p.time?.end && live) break; // still streaming
      events.push(m.role === "user" ? { t, type: "user", text: p.text } : { t, type: "assistant", text: p.text, ...(m.modelID ? { model: m.providerID ? `${m.providerID}/${m.modelID}` : m.modelID } : {}) });
    } else if (p.type === "tool") {
      const s = p.state ?? {};
      const open = s.status === "pending" || s.status === "running";
      if (open && live) break;
      events.push({ t, type: "tool", name: p.tool, input: summarizeInput(s.input, home), isMem: memTool(p.tool) !== null });
      if (!open) events.push({ t: iso(s.time?.end ?? r.t), type: "tool_result", name: p.tool, text: clip(String(s.output ?? s.error ?? ""), 4000), ...(s.status === "error" ? { isError: true } : {}) });
    }
    done++;
  }
  return { events, done };
}

export const PLUGIN_MARK = "hifz-brief-plugin";

/** opencode has no session-start hook: this plugin appends the project brief to the system prompt (fetched once per
 * directory, refreshed every 10 minutes) via experimental.chat.system.transform. */
export function opencodePlugin(mcpCommand: string[]): string {
  const base = mcpCommand[mcpCommand.length - 1] === "mcp" ? mcpCommand.slice(0, -1) : mcpCommand;
  return `// ${PLUGIN_MARK}: written by \`hifz init\`; \`hifz init --uninstall\` (or deleting this file) removes it.
const HIFZ = ${JSON.stringify(base)};
const TTL = 10 * 60 * 1000;
const cache = new Map();

async function brief(dir) {
  const hit = cache.get(dir);
  if (hit && Date.now() - hit.at < TTL) return hit.text;
  let text = "";
  try {
    const p = Bun.spawn([...HIFZ, "hook", "opencode-start", "--cwd", dir], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const timer = setTimeout(() => p.kill(), 15000);
    text = (await new Response(p.stdout).text()).trim();
    clearTimeout(timer);
  } catch {}
  cache.set(dir, { at: Date.now(), text });
  return text;
}

export const HifzBrief = async ({ directory }) => ({
  "experimental.chat.system.transform": async (_input, output) => {
    const text = await brief(directory);
    if (text && Array.isArray(output?.system)) output.system.push(text);
  },
});
`;
}

export function opencodeAdapter(o: AdapterOpts = {}): AgentAdapter {
  const ctx = makeCtx(o);
  const cfgDir = join(ctx.home, ".config/opencode");
  const P = {
    config: existsSync(join(cfgDir, "opencode.jsonc")) && !existsSync(join(cfgDir, "opencode.json")) ? join(cfgDir, "opencode.jsonc") : join(cfgDir, "opencode.json"),
    rules: join(cfgDir, "AGENTS.md"),
    plugin: join(cfgDir, "plugin", "hifz.js"),
    db: join(ctx.home, ".local/share/opencode/opencode.db"),
  };
  const permissionModes = [
    mode("default", "Default (build agent, opencode.json permissions)", []),
    mode("plan", "Plan agent (read-only)", ["--agent", "plan"]),
    mode("auto", "Auto-approve permissions not explicitly denied", ["--auto"], true),
  ];

  let db: Database | null = null;
  const q = <T = any>(sql: string, ...args: any[]): T[] => {
    db ??= openRo(P.db);
    try { return (db?.query(sql).all(...args) ?? []) as T[]; } catch { return []; }
  };

  function summarize(r: any): SessionSummary {
    const [c] = q(`SELECT
        sum(json_extract(m.data,'$.role')='user') turns
      FROM message m WHERE m.session_id=?`, r.id);
    const tools = q<{ tool: string; output: string | null }>(`SELECT json_extract(data,'$.tool') tool,
        CASE WHEN json_extract(data,'$.tool') LIKE '%write' THEN json_extract(data,'$.state.output') END output
      FROM part WHERE session_id=? AND json_extract(data,'$.type')='tool'`, r.id);
    const memWrites: string[] = [];
    let memReads = 0;
    for (const t of tools) {
      const k = memTool(t.tool ?? "");
      if (k === "read") memReads++;
      if (k === "write") { const id = writtenId(t.output ?? ""); if (id && !memWrites.includes(id)) memWrites.push(id); }
    }
    const model = modelOf(r.model);
    return {
      agent: "opencode", id: r.id, cwd: r.directory, scope: ctx.scopeOf(r.directory),
      started: iso(r.time_created), ended: iso(r.time_updated),
      ...(r.title ? { title: clip(r.title, 120) } : {}), ...(model ? { model } : {}),
      turns: c?.turns ?? 0, toolCalls: tools.length, memReads, memWrites, transcriptPath: P.db,
    };
  }

  const SESSION_COLS = "id, directory, title, model, time_created, time_updated";
  return {
    id: "opencode",
    label: "opencode",
    permissionModes,
    detect: () => detectBin(ctx, "opencode", ["opencode"], [P.config, P.rules, P.db]),
    async wiring(): Promise<WiringStatus> {
      const cfg = readJson(P.config), rules = readText(P.rules);
      const mcp = !!cfg?.mcp?.hifz && cfg.mcp.hifz.enabled !== false;
      const details = [mcp ? `mcp: hifz in ${P.config}` : `mcp: no enabled hifz server in ${P.config}`];
      if (cfg?.mcp?.mem) details.push("legacy mem MCP server still configured");
      if (hasLegacyRules(rules)) details.push(`legacy mem rules block in ${P.rules}`);
      const hooks = (readText(P.plugin) ?? "").includes(PLUGIN_MARK);
      details.push(hooks ? `hooks: session brief plugin ${P.plugin}` : `hooks: no hifz plugin at ${P.plugin}`);
      details.push("capture: via session store watcher");
      return { mcp, rules: hasRules(rules), hooks, details };
    },
    async install({ dryRun, mcpCommand }) {
      return applyEdits([
        jsonEdit(P.config, (j) => { j.$schema ??= "https://opencode.ai/config.json"; return setEntry(j, "mcp", "hifz", { type: "local", command: mcpCommand, enabled: true }, "mcp.hifz"); }),
        rulesInstall(P.rules),
        ownedFile(P.plugin, opencodePlugin(mcpCommand), "hifz brief plugin"),
      ], dryRun);
    },
    async uninstall({ dryRun }) {
      return applyEdits([jsonEdit(P.config, (j) => deleteEntry(j, "mcp", "hifz", "mcp.hifz")), rulesUninstall(P.rules), ownedFile(P.plugin, null, "hifz brief plugin")], dryRun);
    },
    matchProcess: (p: ProcInfo) => matchAgent("opencode", p),
    async liveInfo(p, cwd) {
      const sid = /(?:^|\s)(?:-s|--session)[= ](\S+)/.exec(p.args)?.[1];
      const [s] = sid ? q(`SELECT ${SESSION_COLS} FROM session WHERE id=?`, sid)
        : q(`SELECT ${SESSION_COLS} FROM session WHERE directory=? AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 1`, cwd);
      if (!s) return {};
      const out: Partial<LiveSession> = { sessionId: s.id, ...(modelOf(s.model) ? { model: modelOf(s.model) } : {}), ...(s.title ? { lastPrompt: clip(s.title, 220) } : {}) };
      const [u] = q<{ text: string }>(`SELECT json_extract(p.data,'$.text') text FROM part p JOIN message m ON m.id=p.message_id
        WHERE p.session_id=? AND json_extract(m.data,'$.role')='user' AND json_extract(p.data,'$.type')='text' AND json_extract(p.data,'$.synthetic') IS NOT 1
        ORDER BY p.time_created DESC LIMIT 1`, s.id);
      if (u?.text) out.lastPrompt = clip(u.text.trim(), 220);
      const tools = q<{ tool: string; t: number }>(`SELECT json_extract(data,'$.tool') tool, time_created t FROM part WHERE session_id=? AND json_extract(data,'$.type')='tool' ORDER BY time_created DESC`, s.id);
      if (tools[0]) {
        const [last] = q<{ input: string }>(`SELECT json_extract(data,'$.state.input') input FROM part WHERE session_id=? AND json_extract(data,'$.type')='tool' ORDER BY time_created DESC LIMIT 1`, s.id);
        out.lastTool = `${tools[0].tool}: ${summarizeInput(last?.input ?? "", ctx.home)}`;
        out.lastToolAt = iso(tools[0].t);
      }
      out.memCalls = tools.filter((t) => memTool(t.tool ?? "") !== null).length;
      return out;
    },
    async sessions(opts) {
      const where = ["parent_id IS NULL"], args: any[] = [];
      if (opts.cwd) { where.push("directory=?"); args.push(opts.cwd); }
      if (opts.since) { where.push("time_updated>=?"); args.push(Date.parse(opts.since)); }
      const rows = q(`SELECT ${SESSION_COLS} FROM session WHERE ${where.join(" AND ")} ORDER BY time_updated DESC LIMIT ?`, ...args, opts.limit ?? 50);
      return filterSessions(await mapYield(rows, summarize), opts);
    },
    // nextByte is a row cursor here: number of finished parts already returned (unfinished parts are re-read next time)
    async transcript(s, opts) {
      const from = opts?.fromByte ?? 0;
      const rows = q<{ msg: string; data: string; t: number; u: number }>(`SELECT m.data msg, p.data data, p.time_created t, p.time_updated u FROM part p JOIN message m ON m.id=p.message_id
        WHERE p.session_id=? ORDER BY p.time_created, p.id LIMIT -1 OFFSET ?`, s.id, from);
      const { events, done } = opencodeEvents(rows, ctx.home);
      return { events, nextByte: from + done };
    },
    launch(req: RunRequest, env) {
      const bin = ctx.bins.opencode ?? which(ctx, ["opencode"]) ?? "opencode";
      const args = [...modeFlags("opencode", permissionModes, req.mode), ...(req.model ? ["-m", req.model] : [])];
      if (req.headless) return spec(req, bin, ["run", "--format", "json", ...args, ...positional(req.prompt)], env);
      return spec(req, bin, [...args, ...(req.prompt ? [`--prompt=${req.prompt}`] : [])], env);
    },
  };
}
