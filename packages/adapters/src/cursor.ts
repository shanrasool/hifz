// Cursor (cursor-agent CLI + app): ~/.cursor/mcp.json (mcpServers), transcripts in
// ~/.cursor/projects/<path-slug>/agent-transcripts/<id>/<id>.jsonl ({role, message:{content:[{type:"text"}]}}; no timestamps,
// no structured tool calls). Cursor keeps global user rules in its settings DB, not a file, so rules are not installed.
import { existsSync, readdirSync, statSync } from "fs";
import { basename, join } from "path";
import type { AgentAdapter, ProcInfo, RunRequest, SessionEvent, SessionSummary, WiringStatus } from "@hifz/core";
import { type AdapterOpts, detectBin, makeCtx, mode, modeFlags, positional, spec, which } from "./base.ts";
import { matchAgent } from "./procs.ts";
import { FileCache, Summarizer, filterSessions } from "./summary.ts";
import { applyEdits, deleteEntry, flatHooks, jsonEdit, setEntry } from "./wiring.ts";
import { clip, hookCommand, iso, isRealPrompt, eachLine, jsonlFrom, mtime, parse, readJson, textOf, mapYield } from "./util.ts";

export const cursorSlug = (cwd: string) => cwd.replace(/^\/+/, "").replace(/[^a-zA-Z0-9]/g, "-");
const norm = (s: string) => s.replace(/[^a-zA-Z0-9]/g, "-");

/** Lossy slug → existing absolute path (walks the filesystem matching normalized names); "" if unresolvable. */
export function resolveSlug(slug: string, root = "/"): string {
  const walk = (dir: string, rest: string, depth: number): string => {
    if (!rest) return dir;
    if (depth > 24) return "";
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return ""; }
    for (const n of names.sort((a, b) => b.length - a.length)) {
      const k = norm(n);
      if (k && (rest === k || rest.startsWith(k + "-"))) {
        const p = join(dir, n);
        try { if (!statSync(p).isDirectory()) continue; } catch { continue; }
        const r = walk(p, rest.slice(k.length + 1), depth + 1);
        if (r) return r;
      }
    }
    return "";
  };
  return walk(root, slug, 0);
}

const unwrap = (t: string) => (/<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(t)?.[1] ?? t).trim();

export function cursorLineEvents(e: any, t: string): SessionEvent[] {
  const text = textOf(e?.message?.content);
  if (!text.trim()) return [];
  if (e.role === "user") { const u = unwrap(text); return isRealPrompt(u) ? [{ t, type: "user", text: u }] : []; }
  if (e.role === "assistant") return [{ t, type: "assistant", text }];
  return [];
}

const HOOK_RX = /\bhook cursor-start\b/;

export function cursorAdapter(o: AdapterOpts = {}): AgentAdapter {
  const ctx = makeCtx(o);
  const root = join(ctx.home, ".cursor");
  const P = { mcp: join(root, "mcp.json"), hooks: join(root, "hooks.json"), projects: join(root, "projects"), cli: join(root, "cli-config.json") };
  const permissionModes = [
    mode("default", "Default (commands need approval or allowlist)", []),
    mode("auto", "Force-allow commands unless denied", ["--force"], true),
  ];

  const slugCwd = new Map<string, string>();
  const cwdOf = (slug: string) => {
    if (!slugCwd.has(slug)) slugCwd.set(slug, resolveSlug(slug, "/"));
    return slugCwd.get(slug)!;
  };

  function transcripts(slug?: string): { file: string; slug: string }[] {
    const out: { file: string; slug: string }[] = [];
    let slugs: string[] = [];
    try { slugs = slug ? [slug] : readdirSync(P.projects); } catch {}
    for (const s of slugs) {
      const d = join(P.projects, s, "agent-transcripts");
      let ids: string[] = [];
      try { ids = readdirSync(d); } catch { continue; }
      for (const id of ids) {
        const f = join(d, id, `${id}.jsonl`);
        if (existsSync(f)) out.push({ file: f, slug: s });
      }
    }
    return out.sort((a, b) => mtime(b.file) - mtime(a.file));
  }

  const sums = new FileCache<SessionSummary>();
  function summarize(file: string, slug: string, hint?: string): SessionSummary {
    return sums.get(file, () => {
      const sum = new Summarizer();
      const st = statSync(file), t = iso(st.mtimeMs);
      eachLine(file, 0, (l) => { for (const e of cursorLineEvents(parse(l), t)) sum.add(e); });
      const cwd = hint ?? cwdOf(slug);
      return sum.build("cursor", basename(file, ".jsonl"), cwd, ctx.scopeOf(cwd), { started: iso(st.birthtimeMs || st.mtimeMs), ended: t, transcriptPath: file });
    });
  }

  return {
    id: "cursor",
    label: "Cursor",
    permissionModes,
    detect: () => detectBin(ctx, "cursor", ["cursor-agent"], [P.mcp, P.cli, P.projects]),
    async wiring(): Promise<WiringStatus> {
      const cfg = readJson(P.mcp);
      const mcp = !!cfg?.mcpServers?.hifz;
      const details = [mcp ? `mcp: hifz in ${P.mcp}` : `mcp: no hifz server in ${P.mcp}`,
        "rules: Cursor stores global user rules in its settings DB; paste the hifz rules block (Settings → Rules) or add it to a project AGENTS.md"];
      if (cfg?.mcpServers?.mem) details.push("legacy mem MCP server still configured");
      const hooks = HOOK_RX.test(JSON.stringify(readJson(P.hooks)?.hooks?.sessionStart ?? []));
      details.push(hooks ? `hooks: sessionStart brief in ${P.hooks}` : `hooks: no hifz sessionStart hook in ${P.hooks}`);
      return { mcp, rules: false, hooks, details };
    },
    async install({ dryRun, mcpCommand }) {
      const [command, ...args] = mcpCommand;
      return applyEdits([jsonEdit(P.mcp, (j) => setEntry(j, "mcpServers", "hifz", { command, args }, "mcpServers.hifz")),
        jsonEdit(P.hooks, (j) => flatHooks(j, "sessionStart", hookCommand(mcpCommand, "cursor-start"), HOOK_RX))], dryRun);
    },
    async uninstall({ dryRun }) {
      return applyEdits([jsonEdit(P.mcp, (j) => deleteEntry(j, "mcpServers", "hifz", "mcpServers.hifz")),
        jsonEdit(P.hooks, (j) => flatHooks(j, "sessionStart", null, HOOK_RX))], dryRun);
    },
    matchProcess: (p: ProcInfo) => matchAgent("cursor", p),
    async liveInfo(p, cwd) {
      const ws = /--workspace[= ](\S+)/.exec(p.args)?.[1] ?? cwd;
      if (!ws || ws === "/") return {};
      const [t] = transcripts(cursorSlug(ws));
      if (!t) return {};
      const s = summarize(t.file, t.slug, ws);
      return { sessionId: s.id, ...(s.title ? { lastPrompt: clip(s.title, 220) } : {}), memCalls: 0 };
    },
    async sessions(opts) {
      const since = opts.since ? Date.parse(opts.since) : 0, limit = opts.limit ?? 50;
      const files = transcripts(opts.cwd ? cursorSlug(opts.cwd) : undefined).filter((x) => mtime(x.file) >= since).slice(0, limit * 2);
      return filterSessions((await mapYield(files, (x) => summarize(x.file, x.slug, opts.cwd))).filter((s) => s.turns > 0), opts);
    },
    async transcript(s, opts) {
      const file = s.transcriptPath ?? transcripts(cursorSlug(s.cwd)).find((x) => basename(x.file, ".jsonl") === s.id)?.file;
      if (!file) return { events: [], nextByte: opts?.fromByte ?? 0 };
      const { lines, next } = jsonlFrom(file, opts?.fromByte ?? 0);
      const t = iso(mtime(file));
      return { events: lines.flatMap((l) => cursorLineEvents(parse(l), t)), nextByte: next };
    },
    launch(req: RunRequest, env) {
      const bin = ctx.bins.cursor ?? which(ctx, ["cursor-agent"]) ?? "cursor-agent";
      const args = [...modeFlags("cursor", permissionModes, req.mode), ...(req.model ? ["--model", req.model] : [])];
      if (req.headless) return spec(req, bin, ["-p", "--output-format", "stream-json", ...args, ...positional(req.prompt)], env);
      return spec(req, bin, [...args, ...(req.prompt ? positional(req.prompt) : [])], env);
    },
  };
}
