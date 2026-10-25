// Antigravity CLI (agy): MCP in ~/.gemini/config/mcp_config.json (~/.gemini/antigravity/mcp_config.json links to it),
// rules in ~/.gemini/GEMINI.md (shared with Gemini CLI), sessions in ~/.gemini/antigravity-cli/:
//   conversation_summaries.db  (SQLite: title, preview, step_count, workspace_uris, times)
//   conversations/<id>.db      (SQLite `steps` table; each step a protobuf blob, decoded best-effort, schemaless)
// The Antigravity IDE store (~/.gemini/antigravity/conversations/*.pb) is opaque and not read.
import { existsSync, readdirSync } from "fs";
import { join } from "path";
import type { AgentAdapter, ProcInfo, RunRequest, SessionEvent, SessionSummary, WiringStatus } from "@hifz/core";
import { type AdapterOpts, detectBin, makeCtx, mode, modeFlags, spec, which } from "./base.ts";
import { matchAgent } from "./procs.ts";
import { pbAll, pbDecode, pbMsg, pbStr, pbString, pbTime, type PbMsg } from "./protobuf.ts";
import { FileCache, Summarizer, filterSessions } from "./summary.ts";
import { applyEdits, deleteEntry, hasLegacyRules, hasRules, jsonEdit, rulesInstall, rulesUninstall, setEntry } from "./wiring.ts";
import { clip, iso, isoOf, memTool, openRo, parse, readJson, readText, summarizeInput, mapYield } from "./util.ts";

const uriPath = (u: string) => { try { return u.startsWith("file://") ? decodeURIComponent(new URL(u).pathname) : u; } catch { return u; } };
const stepTime = (p: PbMsg | null) => pbTime(pbMsg(p, 5, 1)) ?? pbTime(pbMsg(p, 5, 6)) ?? pbTime(pbMsg(p, 5, 32));

/** First UTF-8 string at depth ≤ 3 (skipping field `skip` at top level). */
function firstString(m: PbMsg | null, skip = -1, depth = 0): string | undefined {
  if (!m || depth > 3) return undefined;
  for (const [f, vals] of m) {
    if (f === skip) continue;
    for (const v of vals) {
      if (!(v instanceof Uint8Array)) continue;
      const sub = pbDecode(v);
      const s = pbString(v);
      if (s !== undefined && (!sub || /\s/.test(s))) return s;
      const inner = firstString(sub, -1, depth + 1);
      if (inner) return inner;
    }
  }
  return undefined;
}

/** One `steps.step_payload` blob → events. Field numbers learned from agy 1.4.x stores. */
export function agyStepEvents(payload: Uint8Array, home = ""): SessionEvent[] {
  const p = pbDecode(payload);
  if (!p) return [];
  const t = iso(stepTime(p) ?? 0);
  const user = pbStr(p, 19, 2) ?? pbStr(p, 19, 3, 1);
  if (user !== undefined) return user.trim() ? [{ t, type: "user", text: user }] : [];
  const planner = pbMsg(p, 20);
  if (planner) {
    const out: SessionEvent[] = [];
    const text = pbStr(planner, 1);
    if (text?.trim()) out.push({ t, type: "assistant", text });
    for (const c of pbAll(planner, 7)) {
      const name = pbStr(c, 2) ?? "tool";
      out.push({ t, type: "tool", name, input: summarizeInput(pbStr(c, 3) ?? "", home), isMem: memTool(name) !== null });
    }
    return out;
  }
  const call = pbMsg(p, 5, 4); // tool execution step: call echoed in metadata, result in a tool-specific field ≥ 100
  if (call) {
    const name = pbStr(call, 2);
    const resField = Math.max(...[...p.keys()].filter((k) => k >= 100), -1);
    const res = resField > 0 ? pbMsg(p, resField) : null;
    const text = pbStr(res, 2, 1) ?? firstString(pbMsg(res, 2)) ?? "";
    return [{ t, type: "tool_result", ...(name ? { name } : {}), text: clip(text, 4000) }];
  }
  return [];
}

export function agyAdapter(o: AdapterOpts = {}): AgentAdapter {
  const ctx = makeCtx(o);
  const g = join(ctx.home, ".gemini"), cli = join(g, "antigravity-cli");
  const P = {
    mcp: existsSync(join(g, "config/mcp_config.json")) || !existsSync(join(g, "antigravity/mcp_config.json")) ? join(g, "config/mcp_config.json") : join(g, "antigravity/mcp_config.json"),
    rules: join(g, "GEMINI.md"),
    summaries: join(cli, "conversation_summaries.db"),
    conversations: join(cli, "conversations"),
    settings: join(cli, "settings.json"),
  };
  const permissionModes = [
    mode("default", "Default (ask for tool permissions)", []),
    mode("plan", "Plan mode", ["--mode", "plan"]),
    mode("accept-edits", "Accept edits", ["--mode", "accept-edits"]),
    mode("auto", "Skip all permission prompts", ["--dangerously-skip-permissions"], true),
  ];

  const convDb = (id: string) => join(P.conversations, `${id}.db`);
  function steps(id: string, from = 0): { idx: number; payload: Uint8Array }[] {
    const db = openRo(convDb(id));
    if (!db) return [];
    try { return (db.query("SELECT idx, step_payload payload FROM steps WHERE idx>=? ORDER BY idx").all(from) as any[]).map((r) => ({ idx: r.idx, payload: new Uint8Array(r.payload ?? []) })); }
    catch { return []; } finally { db.close(); }
  }

  function summaryRows(where = "1", args: any[] = []): any[] {
    const db = openRo(P.summaries);
    if (!db) return [];
    try { return db.query(`SELECT conversation_id id, title, preview, step_count, last_modified_time, last_user_input_time, workspace_uris, parent_conversation_id parent FROM conversation_summaries WHERE ${where} ORDER BY last_modified_time DESC`).all(...args) as any[]; }
    catch { return []; } finally { db.close(); }
  }

  const sums = new FileCache<SessionSummary>();
  function summarize(r: any): SessionSummary {
    const cwd = uriPath((parse(r.workspace_uris) ?? [])[0] ?? "");
    return sums.get(convDb(r.id), () => {
      const sum = new Summarizer();
      for (const s of steps(r.id)) for (const e of agyStepEvents(s.payload, ctx.home)) sum.add(e);
      const title = r.title || r.preview;
      return sum.build("agy", r.id, cwd, ctx.scopeOf(cwd), {
        started: isoOf(r.last_user_input_time) || isoOf(r.last_modified_time), ended: isoOf(r.last_modified_time),
        ...(title ? { title: clip(title, 120) } : {}), transcriptPath: convDb(r.id),
      });
    });
  }

  return {
    id: "agy",
    label: "Antigravity",
    permissionModes,
    detect: () => detectBin(ctx, "agy", ["agy"], [P.mcp, P.rules, P.summaries, P.settings]),
    async wiring(): Promise<WiringStatus> {
      const cfg = readJson(P.mcp), rules = readText(P.rules);
      const mcp = !!cfg?.mcpServers?.hifz && cfg.mcpServers.hifz.disabled !== true;
      const details = [mcp ? `mcp: hifz in ${P.mcp}` : `mcp: no enabled hifz server in ${P.mcp}`];
      if (cfg?.mcpServers?.mem) details.push("legacy mem MCP server still configured");
      if (hasLegacyRules(rules)) details.push(`legacy mem rules block in ${P.rules}`);
      details.push(`rules file ${P.rules} is shared with Gemini CLI`);
      return { mcp, rules: hasRules(rules), hooks: null, details };
    },
    async install({ dryRun, mcpCommand }) {
      const [command, ...args] = mcpCommand;
      return applyEdits([jsonEdit(P.mcp, (j) => setEntry(j, "mcpServers", "hifz", { command, args }, "mcpServers.hifz")), rulesInstall(P.rules)], dryRun);
    },
    async uninstall({ dryRun }) {
      return applyEdits([jsonEdit(P.mcp, (j) => deleteEntry(j, "mcpServers", "hifz", "mcpServers.hifz")), rulesUninstall(P.rules)], dryRun);
    },
    matchProcess: (p: ProcInfo) => matchAgent("agy", p),
    async liveInfo(p, cwd) {
      const id = /--conversation[= ](\S+)/.exec(p.args)?.[1];
      const [r] = id ? summaryRows("conversation_id=?", [id]) : summaryRows("parent_conversation_id='' AND workspace_uris LIKE ?", [`%${JSON.stringify("file://" + encodeURI(cwd)).slice(1, -1)}"%`]);
      if (!r) return {};
      const evs = steps(r.id, Math.max(0, (r.step_count ?? 0) - 200)).flatMap((s) => agyStepEvents(s.payload, ctx.home));
      const lastTool = [...evs].reverse().find((e) => e.type === "tool") as Extract<SessionEvent, { type: "tool" }> | undefined;
      const lastUser = [...evs].reverse().find((e) => e.type === "user") as Extract<SessionEvent, { type: "user" }> | undefined;
      const prompt = lastUser?.text ?? r.preview ?? "";
      return {
        sessionId: r.id, ...(prompt ? { lastPrompt: clip(prompt.trim(), 220) } : {}),
        ...(lastTool ? { lastTool: `${lastTool.name}: ${lastTool.input}`, lastToolAt: lastTool.t } : {}),
        memCalls: evs.filter((e) => e.type === "tool" && e.isMem).length,
      };
    },
    async sessions(opts) {
      const where = ["parent_conversation_id=''"], args: any[] = [];
      if (opts.since) { where.push("last_modified_time>=?"); args.push(opts.since.replace("T", " ").replace("Z", "")); }
      let rows = summaryRows(where.join(" AND "), args);
      if (!rows.length && !existsSync(P.summaries)) { // no summary db: list conversation files directly
        try { rows = readdirSync(P.conversations).filter((f) => f.endsWith(".db")).map((f) => ({ id: f.slice(0, -3), workspace_uris: "[]", parent: "" })); } catch {}
      }
      const limit = opts.limit ?? 50;
      const list = rows.map((r) => (opts.cwd ? { r, cwd: uriPath((parse(r.workspace_uris) ?? [])[0] ?? "") } : { r, cwd: "" }))
        .filter((x) => !opts.cwd || x.cwd === opts.cwd).slice(0, limit * 2);
      return filterSessions(await mapYield(list, (x) => summarize(x.r)), opts);
    },
    // nextByte is a step-index cursor (steps.idx)
    async transcript(s, opts) {
      const rows = steps(s.id, opts?.fromByte ?? 0);
      const events = rows.flatMap((r) => agyStepEvents(r.payload, ctx.home));
      return { events, nextByte: rows.length ? rows[rows.length - 1].idx + 1 : opts?.fromByte ?? 0 };
    },
    launch(req: RunRequest, env) {
      const bin = ctx.bins.agy ?? which(ctx, ["agy"]) ?? "agy";
      const args = [...modeFlags("agy", permissionModes, req.mode), ...(req.model ? ["--model", req.model] : [])];
      // Go flag parsing: a value starting with "-" could be read as a flag, so pad it
      const p = req.prompt.startsWith("-") ? " " + req.prompt : req.prompt;
      if (req.headless) return spec(req, bin, [...args, "--output-format", "stream-json", "-p", p], env);
      return spec(req, bin, [...args, ...(req.prompt ? [`--prompt-interactive=${req.prompt}`] : [])], env);
    },
  };
}
