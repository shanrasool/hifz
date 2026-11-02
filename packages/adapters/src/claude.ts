// Claude Code: ~/.claude.json (mcpServers), ~/.claude/settings.json (hooks), ~/.claude/CLAUDE.md (rules),
// ~/.claude/sessions/<pid>.json (live pid → session), ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl (transcripts).
import { existsSync, readdirSync } from "fs";
import { basename, join } from "path";
import type { AgentAdapter, LiveSession, ProcInfo, RunRequest, SessionEvent, SessionSummary, WiringStatus } from "@hifz/core";
import { type AdapterOpts, detectBin, makeCtx, mode, modeFlags, positional, spec, which } from "./base.ts";
import { matchAgent } from "./procs.ts";
import { FileCache, Summarizer, filterSessions } from "./summary.ts";
import { applyEdits, deleteEntry, hasLegacyRules, hasRules, jsonEdit, rulesInstall, rulesUninstall, setEntry, type Edit } from "./wiring.ts";
import { claudeSlug, clip, hookCommand, isRealPrompt, jsonlFrom, memTool, mtime, parse, readJson, readText, summarizeInput, tailLines, textOf, mapYield } from "./util.ts";

const HIFZ_HOOK_RX = /\bhook claude-(start|stop)\b/;
const LEGACY_HOOK_RX = /mem\.ts hook-(start|stop)\b/;

/** Claude transcript line → events. `names` maps tool_use ids to tool names across lines. */
export function claudeLineEvents(e: any, names: Map<string, string>, home = ""): SessionEvent[] {
  if (!e || e.isSidechain || e.isMeta || e.isCompactSummary || (e.type !== "user" && e.type !== "assistant")) return [];
  const t: string = e.timestamp ?? "";
  const content = e.message?.content;
  const out: SessionEvent[] = [];
  if (e.type === "assistant") {
    const model = e.message?.model && e.message.model !== "<synthetic>" ? e.message.model : undefined;
    for (const c of Array.isArray(content) ? content : []) {
      if (c?.type === "text" && c.text?.trim()) out.push({ t, type: "assistant", text: c.text, ...(model ? { model } : {}) });
      else if (c?.type === "tool_use") {
        names.set(c.id, c.name);
        out.push({ t, type: "tool", name: c.name, input: summarizeInput(c.input, home), isMem: memTool(c.name) !== null });
      }
    }
    return out;
  }
  if ((e.origin?.kind ?? "human") !== "human" && typeof content === "string") return [];
  if (typeof content === "string") { if (isRealPrompt(content)) out.push({ t, type: "user", text: content }); return out; }
  for (const c of Array.isArray(content) ? content : []) {
    if (c?.type === "tool_result") {
      const name = names.get(c.tool_use_id);
      out.push({ t, type: "tool_result", ...(name ? { name } : {}), text: clip(textOf(c.content), 4000), ...(c.is_error ? { isError: true } : {}) });
    } else if (c?.type === "text" && isRealPrompt(c.text ?? "") && (e.origin?.kind ?? "human") === "human") out.push({ t, type: "user", text: c.text });
  }
  return out;
}

export function claudeAdapter(o: AdapterOpts = {}): AgentAdapter {
  const ctx = makeCtx(o);
  const P = {
    claudeJson: join(ctx.home, ".claude.json"),
    settings: join(ctx.home, ".claude/settings.json"),
    rules: join(ctx.home, ".claude/CLAUDE.md"),
    projects: join(ctx.home, ".claude/projects"),
    sessions: join(ctx.home, ".claude/sessions"),
  };
  const permissionModes = [
    mode("default", "Default (ask before edits and commands)", []),
    mode("plan", "Plan (read-only, proposes a plan)", ["--permission-mode", "plan"]),
    mode("accept-edits", "Accept edits (auto-approve file edits)", ["--permission-mode", "acceptEdits"]),
    mode("auto", "Auto (skip all permission checks)", ["--dangerously-skip-permissions"], true),
  ];

  const summaries = new FileCache<SessionSummary>();
  function summarize(file: string): SessionSummary {
    return summaries.get(file, () => {
      const sum = new Summarizer(), names = new Map<string, string>();
      let cwd = "", aiTitle = "";
      for (const l of jsonlFrom(file).lines) {
        const e = parse(l);
        if (!e) continue;
        if (!cwd && typeof e.cwd === "string" && !e.isSidechain) cwd = e.cwd;
        if (e.type === "ai-title" && e.aiTitle) aiTitle = e.aiTitle;
        for (const ev of claudeLineEvents(e, names, ctx.home)) sum.add(ev);
      }
      return sum.build("claude", basename(file, ".jsonl"), cwd, ctx.scopeOf(cwd), { transcriptPath: file, ...(aiTitle ? { title: clip(aiTitle, 120) } : {}) });
    });
  }

  // last tool / prompt / model from the transcript tail (legacy ui.ts scanTranscript)
  const tails = new FileCache<Partial<LiveSession>>();
  function scanTail(tp: string): Partial<LiveSession> {
    return tails.get(tp, () => {
      let tool = "", prompt = "", model = "", toolTs = "", memCalls = 0;
      const lines = tailLines(tp, 6 << 20);
      for (let i = lines.length - 1; i >= 0; i--) {
        const l = lines[i];
        const isA = l.includes('"type":"assistant"'), isU = !isA && l.includes('"type":"user"');
        if (isA && /"name":"mcp__(hifz|mem)__/.test(l)) memCalls++;
        if (tool && prompt && model) continue;
        if (!(isA && ((!tool && l.includes('"tool_use"')) || !model)) && !(isU && !prompt && !l.includes('"tool_result"'))) continue;
        const e = parse(l);
        if (!e || e.isSidechain || e.isMeta || e.isCompactSummary) continue;
        if (e.type === "assistant") {
          if (!model && e.message?.model && e.message.model !== "<synthetic>") model = e.message.model;
          if (!tool) for (const c of e.message?.content ?? []) if (c.type === "tool_use") { tool = `${c.name}: ${summarizeInput(c.input, ctx.home)}`; toolTs = e.timestamp ?? ""; }
        } else if (e.type === "user" && !prompt) {
          const t = textOf(e.message?.content).replace(/\[Image[^\]]*\]\s*/g, "").trim();
          if (isRealPrompt(t) && (e.origin?.kind ?? "human") === "human") prompt = clip(t, 220);
        }
      }
      return { ...(model ? { model } : {}), ...(prompt ? { lastPrompt: prompt } : {}), ...(tool ? { lastTool: tool, lastToolAt: toolTs } : {}), memCalls };
    });
  }

  function transcriptFor(pid: number, cwd: string): { file: string; sessionId?: string } {
    const sess = readJson(join(P.sessions, `${pid}.json`));
    const dir = join(P.projects, claudeSlug(sess?.cwd ?? cwd));
    if (sess?.sessionId) { const f = join(dir, sess.sessionId + ".jsonl"); if (existsSync(f)) return { file: f, sessionId: sess.sessionId }; }
    // no transcript for the pid's session (new session, nothing written yet): newest transcript for this cwd (approximate).
    // The id must name the file we read, or `claude --resume <id>` fails with "No conversation found".
    try {
      const f = readdirSync(dir).filter((x) => x.endsWith(".jsonl")).map((x) => join(dir, x)).sort((a, b) => mtime(b) - mtime(a))[0];
      return f ? { file: f, sessionId: basename(f, ".jsonl") } : { file: "" };
    } catch { return { file: "" }; }
  }
  // newest ai-title, else whatever we found last time (titles are written once, early, and scroll out of the tail)
  const titles = new FileCache<string>(), lastTitle = new Map<string, string>();
  const aiTitle = (file: string) => titles.get(file, () => {
    for (const l of tailLines(file, 256 << 10).reverse()) if (l.includes('"ai-title"')) { const e = parse(l); if (e?.aiTitle) { lastTitle.set(file, clip(e.aiTitle, 120)); break; } }
    if (!lastTitle.has(file)) lastTitle.set(file, summarize(file).title ?? "");
    return lastTitle.get(file)!;
  });

  function hooksEdit(mcpCommand: string[] | null): Edit {
    return jsonEdit(P.settings, (s) => {
      const changes: string[] = [];
      s.hooks ??= {};
      for (const [event, hook, matcher] of [["SessionStart", "claude-start", "startup|resume|clear|compact"], ["Stop", "claude-stop", ""]] as const) {
        const groups: any[] = Array.isArray(s.hooks[event]) ? s.hooks[event] : [];
        const want = mcpCommand ? hookCommand(mcpCommand, hook) : null;
        let present = false, removed = 0;
        for (const g of groups) {
          if (!Array.isArray(g?.hooks)) continue;
          g.hooks = g.hooks.filter((h: any) => {
            const cmd = String(h?.command ?? "");
            if (want && cmd === want && !present) { present = true; return true; }
            if (HIFZ_HOOK_RX.test(cmd) || (mcpCommand && LEGACY_HOOK_RX.test(cmd))) { removed++; return false; }
            return true;
          });
        }
        const kept = groups.filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
        if (want && !present) kept.push({ matcher, hooks: [{ type: "command", command: want, timeout: 10 }] });
        if (removed || (want && !present)) {
          changes.push(want ? `${event} → ${hook}${removed ? ` (replaced ${removed} old hook${removed > 1 ? "s" : ""})` : ""}` : `remove ${event} hifz hook`);
          if (kept.length) s.hooks[event] = kept; else delete s.hooks[event];
        }
      }
      if (!Object.keys(s.hooks).length) delete s.hooks;
      return changes.length ? `hooks: ${changes.join(", ")}` : null;
    });
  }

  return {
    id: "claude",
    label: "Claude Code",
    permissionModes,
    detect: () => detectBin(ctx, "claude", ["claude"], [P.claudeJson, P.settings, P.rules, P.projects]),
    async wiring(): Promise<WiringStatus> {
      const cj = readJson(P.claudeJson), st = readJson(P.settings), rules = readText(P.rules);
      const cmds = JSON.stringify(st?.hooks ?? {});
      const details: string[] = [];
      const mcp = !!cj?.mcpServers?.hifz;
      details.push(mcp ? `mcp: hifz in ${P.claudeJson}` : `mcp: no hifz server in ${P.claudeJson}`);
      if (cj?.mcpServers?.mem) details.push("legacy mem MCP server still configured");
      const hooks = /hook claude-start/.test(cmds) && /hook claude-stop/.test(cmds);
      details.push(hooks ? "hooks: SessionStart + Stop → hifz" : "hooks: hifz hooks missing");
      if (LEGACY_HOOK_RX.test(cmds)) details.push("legacy mem.ts hooks present (replaced on install)");
      if (hasLegacyRules(rules)) details.push(`legacy mem rules block in ${P.rules}`);
      if (st?.autoMemoryEnabled === false) details.push("native auto-memory disabled");
      return { mcp, rules: hasRules(rules), hooks, details };
    },
    async install({ dryRun, mcpCommand }) {
      const [command, ...args] = mcpCommand;
      return applyEdits([
        jsonEdit(P.claudeJson, (j) => setEntry(j, "mcpServers", "hifz", { type: "stdio", command, args, env: {} }, "mcpServers.hifz")),
        rulesInstall(P.rules),
        hooksEdit(mcpCommand),
      ], dryRun);
    },
    async uninstall({ dryRun }) {
      return applyEdits([
        jsonEdit(P.claudeJson, (j) => deleteEntry(j, "mcpServers", "hifz", "mcpServers.hifz")),
        rulesUninstall(P.rules),
        hooksEdit(null),
      ], dryRun);
    },
    matchProcess: (p: ProcInfo) => matchAgent("claude", p),
    async liveInfo(p, cwd) {
      const { file, sessionId } = transcriptFor(p.pid, cwd);
      if (!file) return {};
      const title = aiTitle(file);
      return { ...(sessionId ? { sessionId } : {}), transcriptPath: file, ...(title ? { title } : {}), ...scanTail(file) };
    },
    async sessions(opts) {
      const dirs = opts.cwd ? [join(P.projects, claudeSlug(opts.cwd))] : (() => { try { return readdirSync(P.projects).map((d) => join(P.projects, d)); } catch { return []; } })();
      const since = opts.since ? Date.parse(opts.since) : 0;
      const files: { f: string; mt: number }[] = [];
      for (const d of dirs) {
        let names: string[] = [];
        try { names = readdirSync(d).filter((x) => x.endsWith(".jsonl")); } catch {}
        for (const n of names) { const f = join(d, n), mt = mtime(f); if (mt >= since) files.push({ f, mt }); }
      }
      files.sort((a, b) => b.mt - a.mt);
      const limit = opts.limit ?? 50;
      return filterSessions((await mapYield(files.slice(0, limit * 2), (x) => summarize(x.f))).filter((s) => s.turns > 0 || s.toolCalls > 0), opts);
    },
    async transcript(s, opts) {
      const file = s.transcriptPath ?? join(P.projects, claudeSlug(s.cwd), s.id + ".jsonl");
      const { lines, next } = jsonlFrom(file, opts?.fromByte ?? 0);
      const names = new Map<string, string>(), events: SessionEvent[] = [];
      for (const l of lines) events.push(...claudeLineEvents(parse(l), names, ctx.home));
      return { events, nextByte: next };
    },
    launch(req: RunRequest, env) {
      const bin = ctx.bins.claude ?? which(ctx, ["claude"]) ?? "claude";
      const args = [...modeFlags("claude", permissionModes, req.mode), ...(req.model ? ["--model", req.model] : [])];
      if (req.headless) return spec(req, bin, ["-p", "--output-format", "stream-json", "--verbose", ...args], env, req.prompt);
      return spec(req, bin, [...args, ...(req.prompt ? positional(req.prompt) : [])], env);
    },
  };
}
