// Gemini CLI: ~/.gemini/settings.json (mcpServers), ~/.gemini/GEMINI.md (rules),
// ~/.gemini/tmp/<sha256(cwd)>/chats/session-<ts>-<id8>.json (one JSON document per session; cwd only as a hash).
import { createHash } from "crypto";
import { readdirSync, type Dirent } from "fs";
import { join } from "path";
import type { AgentAdapter, ProcInfo, RunRequest, SessionEvent, SessionSummary, WiringStatus } from "@hifz/core";
import { type AdapterOpts, type Ctx, detectBin, makeCtx, mode, modeFlags, spec, which } from "./base.ts";
import { matchAgent } from "./procs.ts";
import { FileCache, Summarizer, filterSessions } from "./summary.ts";
import { applyEdits, deleteEntry, hasLegacyRules, hasRules, jsonEdit, lifecycleHooks, rulesInstall, rulesUninstall, setEntry } from "./wiring.ts";
import { clip, hookCommand, isoOf, memTool, mtime, readJson, readText, summarizeInput, mapYield } from "./util.ts";

export const geminiHash = (cwd: string) => createHash("sha256").update(cwd).digest("hex");

/** Gemini session JSON → events (from message index `from`). */
export function geminiEvents(doc: any, from = 0, home = ""): SessionEvent[] {
  const out: SessionEvent[] = [];
  const msgs: any[] = Array.isArray(doc?.messages) ? doc.messages : [];
  for (const m of msgs.slice(from)) {
    const t = isoOf(m.timestamp);
    const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((x: any) => x?.text ?? "").join("") : "";
    if (m.type === "user" && text.trim()) out.push({ t, type: "user", text });
    else if (m.type === "gemini") {
      if (text.trim()) out.push({ t, type: "assistant", text, ...(m.model ? { model: m.model } : {}) });
      for (const c of m.toolCalls ?? []) {
        out.push({ t: isoOf(c.timestamp) || t, type: "tool", name: c.name, input: summarizeInput(c.args, home), isMem: memTool(c.name) !== null });
        const r = (Array.isArray(c.result) ? c.result : []).map((x: any) => x?.functionResponse?.response).find(Boolean) ?? {};
        const res = r.output ?? r.error ?? c.resultDisplay ?? "";
        out.push({ t: isoOf(c.timestamp) || t, type: "tool_result", name: c.name, text: clip(typeof res === "string" ? res : JSON.stringify(res), 4000), ...(r.error || c.status === "error" ? { isError: true } : {}) });
      }
    }
  }
  return out;
}

/** Reverse sha256(cwd) → cwd from known dirs + a shallow walk of home (cached). */
function hashResolver(ctx: Ctx) {
  const map = new Map<string, string>();
  let walked = false;
  const addDir = (d: string) => { if (d) map.set(geminiHash(d), d); };
  return (hash: string, hint?: string): string => {
    if (hint) addDir(hint);
    if (map.has(hash)) return map.get(hash)!;
    addDir(ctx.home);
    for (const d of ctx.knownDirs()) addDir(d);
    if (!map.has(hash) && !walked) {
      walked = true;
      const SKIP = /^(\.|node_modules$|Library$|Applications$|dist$|build$|target$|Pictures$|Music$|Movies$)/;
      let queue = [ctx.home], budget = 6000;
      for (let depth = 0; depth < 4 && queue.length && budget > 0; depth++) {
        const next: string[] = [];
        for (const d of queue) {
          let ents: Dirent[] = [];
          try { ents = readdirSync(d, { withFileTypes: true }); } catch { continue; }
          for (const e of ents) if (e.isDirectory() && !SKIP.test(e.name) && budget-- > 0) { const p = join(d, e.name); addDir(p); next.push(p); }
        }
        queue = next;
      }
    }
    return map.get(hash) ?? "";
  };
}

const HOOK_RX = /\bhook gemini-start\b/;
// SessionStart (startup, resume, clear) → brief as hookSpecificOutput.additionalContext. Gemini's timeout is in ms.
const startHook = (j: any, mcpCommand: string[] | null) => lifecycleHooks(j, [
  { event: "SessionStart", command: mcpCommand ? hookCommand(mcpCommand, "gemini-start") : null, matcher: "", timeout: 15000, extra: { name: "hifz-brief" } },
], HOOK_RX);
const join2 = (a: string | null, b: string | null) => (a && b ? `${a}; ${b}` : a ?? b);

export function geminiAdapter(o: AdapterOpts = {}): AgentAdapter {
  const ctx = makeCtx(o);
  const root = join(ctx.home, ".gemini");
  const P = { settings: join(root, "settings.json"), rules: join(root, "GEMINI.md"), tmp: join(root, "tmp") };
  const permissionModes = [
    mode("default", "Default (prompt for approval)", ["--approval-mode", "default"]),
    // gemini 0.25 has no read-only mode; headless runs drop tools that need approval, interactive runs still prompt
    mode("plan", "Plan (approval required; headless runs get read-only tools)", ["--approval-mode", "default"]),
    mode("accept-edits", "Auto-approve edit tools", ["--approval-mode", "auto_edit"]),
    mode("auto", "YOLO (auto-approve all tools)", ["--approval-mode", "yolo"], true),
  ];
  const resolve = hashResolver(ctx);

  function chatFiles(hash?: string): string[] {
    const out: string[] = [];
    let hashes: string[] = [];
    try { hashes = hash ? [hash] : readdirSync(P.tmp).filter((h) => /^[0-9a-f]{64}$/.test(h)); } catch {}
    for (const h of hashes) {
      const d = join(P.tmp, h, "chats");
      try { for (const f of readdirSync(d)) if (f.startsWith("session-") && f.endsWith(".json")) out.push(join(d, f)); } catch {}
    }
    return out.sort((a, b) => mtime(b) - mtime(a));
  }

  const summaries = new FileCache<SessionSummary | null>();
  function summarize(file: string, hint?: string): SessionSummary | null {
    return summaries.get(file, () => {
      const doc = readJson(file);
      if (!doc) return null;
      const sum = new Summarizer();
      for (const e of geminiEvents(doc, 0, ctx.home)) sum.add(e);
      const cwd = resolve(doc.projectHash ?? "", hint);
      return sum.build("gemini", doc.sessionId ?? file, cwd, ctx.scopeOf(cwd), {
        started: isoOf(doc.startTime), ...(doc.lastUpdated ? { ended: isoOf(doc.lastUpdated) } : {}), transcriptPath: file,
      });
    });
  }

  return {
    id: "gemini",
    label: "Gemini CLI",
    permissionModes,
    detect: () => detectBin(ctx, "gemini", ["gemini"], [P.settings, P.rules, P.tmp]),
    async wiring(): Promise<WiringStatus> {
      const s = readJson(P.settings), rules = readText(P.rules);
      const mcp = !!s?.mcpServers?.hifz;
      const details = [mcp ? `mcp: hifz in ${P.settings}` : `mcp: no hifz server in ${P.settings}`];
      if (s?.mcpServers?.mem) details.push("legacy mem MCP server still configured");
      if (hasLegacyRules(rules)) details.push(`legacy mem rules block in ${P.rules}`);
      details.push(`rules file ${P.rules} is shared with Antigravity (agy)`);
      const hooks = HOOK_RX.test(JSON.stringify(s?.hooks?.SessionStart ?? []));
      details.push(hooks ? `hooks: SessionStart brief in ${P.settings}` : `hooks: no hifz SessionStart hook in ${P.settings}`);
      return { mcp, rules: hasRules(rules), hooks, details };
    },
    async install({ dryRun, mcpCommand }) {
      const [command, ...args] = mcpCommand;
      return applyEdits([jsonEdit(P.settings, (j) => join2(setEntry(j, "mcpServers", "hifz", { command, args }, "mcpServers.hifz"), startHook(j, mcpCommand))),
        rulesInstall(P.rules)], dryRun);
    },
    async uninstall({ dryRun }) {
      return applyEdits([jsonEdit(P.settings, (j) => join2(deleteEntry(j, "mcpServers", "hifz", "mcpServers.hifz"), startHook(j, null))), rulesUninstall(P.rules)], dryRun);
    },
    matchProcess: (p: ProcInfo) => matchAgent("gemini", p),
    async liveInfo(_p, cwd) {
      const [file] = chatFiles(geminiHash(cwd));
      const s = file ? summarize(file, cwd) : null;
      if (!s) return {};
      const events = geminiEvents(readJson(file), 0, ctx.home);
      const lastTool = [...events].reverse().find((e) => e.type === "tool") as Extract<SessionEvent, { type: "tool" }> | undefined;
      const lastUser = [...events].reverse().find((e) => e.type === "user") as Extract<SessionEvent, { type: "user" }> | undefined;
      return {
        sessionId: s.id, ...(s.model ? { model: s.model } : {}),
        ...(lastUser ? { lastPrompt: clip(lastUser.text.trim(), 220) } : {}),
        ...(lastTool ? { lastTool: `${lastTool.name}: ${lastTool.input}`, lastToolAt: lastTool.t } : {}),
        memCalls: events.filter((e) => e.type === "tool" && e.isMem).length,
      };
    },
    async sessions(opts) {
      const since = opts.since ? Date.parse(opts.since) : 0, limit = opts.limit ?? 50;
      const files = chatFiles(opts.cwd ? geminiHash(opts.cwd) : undefined).filter((f) => mtime(f) >= since).slice(0, limit * 2);
      const byId = new Map<string, SessionSummary>(); // resumed sessions can span several files: keep the newest
      for (const s of await mapYield(files, (f) => summarize(f, opts.cwd))) if (s && s.turns > 0 && !byId.has(s.id)) byId.set(s.id, s);
      return filterSessions([...byId.values()], opts);
    },
    // nextByte is a message-index cursor (the store is one JSON document rewritten per message)
    async transcript(s, opts) {
      const file = s.transcriptPath ?? chatFiles(geminiHash(s.cwd)).find((f) => readJson(f)?.sessionId === s.id);
      const doc = file ? readJson(file) : null;
      const n = Array.isArray(doc?.messages) ? doc.messages.length : 0;
      const from = Math.min(opts?.fromByte ?? 0, n);
      return { events: doc ? geminiEvents(doc, from, ctx.home) : [], nextByte: Math.max(from, n) };
    },
    launch(req: RunRequest, env) {
      const bin = ctx.bins.gemini ?? which(ctx, ["gemini"]) ?? "gemini";
      const args = [...modeFlags("gemini", permissionModes, req.mode), ...(req.model ? ["-m", req.model] : [])];
      // piped stdin + no positional query = one-shot, non-interactive run
      if (req.headless) return spec(req, bin, ["--output-format", "stream-json", ...args], env, req.prompt);
      return spec(req, bin, [...args, ...(req.prompt ? [`--prompt-interactive=${req.prompt}`] : [])], env);
    },
  };
}
