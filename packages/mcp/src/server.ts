// stdio MCP server (newline-delimited JSON-RPC), ported from legacy mem.ts mcp(). Thin client of the daemon.
import { HifzError } from "@hifz/core";
import type { AskEvent, Kind, PermissionMode, Status } from "@hifz/core";
import { DaemonUnreachable, HifzClient, VERSION } from "@hifz/daemon";
import { connectBackend, daemonBackend, hifzHome, needDaemon, type Backend, type OpenCore, type SpawnDaemon } from "./backend.ts";
import { agentLines, chunkText, closeText, hitsText, memoryText, runLine, writeText } from "./format.ts";

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// legacy mem_* schemas (rule files written for the old `mem` tool call these)
const LEGACY = [
  { name: "mem_search", description: "Search project memory + indexed md docs (FTS). Use BEFORE reading md files. Returns ids: m=memory, c=doc chunk.",
    inputSchema: { type: "object", properties: { q: { type: "string" }, project: { type: "string", description: "project name; omit = current first, then all" },
      kind: { type: "string", description: "memories only, of this kind" }, limit: { type: "number" } }, required: ["q"] } },
  { name: "mem_get", description: "Full text of id (m12 / c345). around=N adds neighbour chunks.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, around: { type: "number" } }, required: ["id"] } },
  { name: "mem_write", description: "Save durable memory. kind: decision|fact|status|todo|preference|feedback|reference. Same key in project supersedes old. status defaults key=status-<area>. preference/feedback default global.",
    inputSchema: { type: "object", properties: { kind: { type: "string" }, body: { type: "string", description: "1-3 terse sentences; include why" },
      key: { type: "string", description: "stable topic slug, e.g. auth-flow" }, project: { type: "string" }, area: { type: "string" }, tags: { type: "string" } }, required: ["kind", "body"] } },
  { name: "mem_close", description: "Set memory status: done (todo finished) | superseded | deleted (wrong).",
    inputSchema: { type: "object", properties: { id: { type: "string" }, status: { type: "string" } }, required: ["id", "status"] } },
  { name: "mem_brief", description: "Status/decisions/todos/prefs brief for a project (auto-injected in Claude; call manually elsewhere).",
    inputSchema: { type: "object", properties: { project: { type: "string" }, area: { type: "string" } } } },
];

const S = { type: "string" } as const, N = { type: "number" } as const, B = { type: "boolean" } as const;
export const TOOLS = [
  { name: "hifz_search", description: "Search memories + indexed project docs. Use BEFORE reading md files. Returns one line per hit: m<id>=memory, c<id>=doc chunk.",
    inputSchema: { type: "object", properties: { q: S, project: { type: "string", description: "project name; omit = current first, then all" }, area: S,
      kind: { type: "string", description: "memories only, of this kind" }, limit: N, mode: { type: "string", enum: ["keyword", "hybrid"] },
      docs: { type: "boolean", description: "include doc chunks (default true)" } }, required: ["q"] } },
  { name: "hifz_get", description: "Full text of id (m12 / c345). around=N (≤3) adds neighbour chunks.",
    inputSchema: { type: "object", properties: { id: S, around: N }, required: ["id"] } },
  { name: "hifz_write", description: "Save durable memory. kind: decision|fact|status|todo|preference|feedback|reference. Same key in project supersedes old. status defaults key=status-<area>. preference/feedback default global. Secrets are refused.",
    inputSchema: { type: "object", properties: { kind: S, body: { type: "string", description: "1-3 terse sentences; include why" },
      key: { type: "string", description: "stable topic slug, e.g. auth-flow" }, project: S, area: S,
      tags: { type: "string", description: "comma separated" }, links: { type: "array", items: S, description: "m12 | file:<path> | commit:<sha> | url:<u>" } }, required: ["kind", "body"] } },
  { name: "hifz_close", description: "Set memory status: done (todo finished) | superseded | deleted (wrong) | active.",
    inputSchema: { type: "object", properties: { id: S, status: S }, required: ["id", "status"] } },
  { name: "hifz_brief", description: "Status/decisions/todos/prefs brief for a project (default: current dir).",
    inputSchema: { type: "object", properties: { project: S, area: S } } },
  { name: "hifz_ask", description: "Ask a question; a model searches memory + docs and answers with [m12]/[c34] citations. Slower than hifz_search; use for synthesis.",
    inputSchema: { type: "object", properties: { q: S, project: S }, required: ["q"] } },
  { name: "agent_run", description: "Run another coding agent (claude|codex|opencode|gemini|agy|cursor) on a prompt. headless (default) captures output; false opens a terminal in the hifz app. auto/skip-permission modes need user approval in the app.",
    inputSchema: { type: "object", properties: { agent: S, prompt: S, mode: { type: "string", enum: ["default", "plan", "accept-edits", "auto"] }, headless: B, model: S,
      cwd: { type: "string", description: "default: current dir" }, wait: { type: "number", description: "seconds to wait for a headless run to finish (default 0)" } }, required: ["agent", "prompt"] } },
  { name: "agent_status", description: "Status + output tail of a run started with agent_run.",
    inputSchema: { type: "object", properties: { id: S, tail: { type: "number", description: "chars of output (default 2000)" } }, required: ["id"] } },
  { name: "agent_list", description: "Installed agents, their live sessions, and active/recent runs.", inputSchema: { type: "object", properties: {} } },
];

// the legacy mem_* names are always callable, but only listed with HIFZ_MEM_ALIASES=1: every listed tool costs agents context
export const LEGACY_TOOLS = LEGACY;
export const listTools = (env: Record<string, string | undefined>) => (/^(1|true|yes|on)$/i.test(env.HIFZ_MEM_ALIASES ?? "") ? [...TOOLS, ...LEGACY] : TOOLS);

export interface McpOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  openCore?: OpenCore; // daemon-down fallback, wired by the integrator
  connect?: () => Promise<Backend>; // override backend selection (tests)
  spawnDaemon?: SpawnDaemon; // start a daemon when none answers (auto-spawn), wired by the integrator
  probeMs?: number; // while on the core fallback, how often to look for a daemon again (default 5s)
}

type Result = { text: string; isError?: boolean };

export function createTools(o: McpOptions = {}) {
  const env = o.env ?? process.env;
  const home = o.home ?? hifzHome(env);
  const cwd = o.cwd ?? env.HIFZ_CWD ?? env.MEM_CWD ?? process.cwd();
  const agent = env.HIFZ_AGENT || "unknown";
  const connect = o.connect ?? (() => connectBackend({ home, openCore: o.openCore, spawnDaemon: o.spawnDaemon }));
  const probeMs = o.probeMs ?? 5_000;
  let backend: Promise<Backend> | null = null;
  let lastProbe = Date.now();
  let reindexed = false;

  const get = async (): Promise<Backend> => {
    const cur = backend && (await backend.catch(() => null));
    // on the in-process fallback: hand back to the daemon as soon as one answers, so there is one writer again
    if (cur?.kind === "core" && Date.now() - lastProbe >= probeMs) {
      lastProbe = Date.now();
      const c = await HifzClient.connect(home, 300);
      if (c) {
        const old = cur.core;
        backend = Promise.resolve(daemonBackend(c));
        // calls already running on the old core finish first
        if (old) setTimeout(() => old.shutdown(), 30_000).unref?.();
      }
    }
    return (backend ??= connect().then((b) => { lastProbe = Date.now(); return b; }, (e) => { backend = null; throw e; }));
  };

  async function run(name: string, a: any, b: Backend): Promise<string> {
    switch (name) {
      case "hifz_search": case "mem_search": {
        if (!reindexed) { reindexed = true; try { await b.reindex({ cwd }); } catch {} }
        return hitsText(await b.search(String(a.q ?? ""), {
          project: a.project || undefined, area: a.area || undefined, kind: (a.kind || undefined) as Kind | undefined,
          limit: a.limit != null ? +a.limit : undefined, mode: a.mode || undefined, docs: a.docs === false ? false : undefined, cwd,
        }));
      }
      case "hifz_get": case "mem_get": {
        const id = String(a.id ?? "").trim();
        try {
          if (/^m[0-9a-z]+$/.test(id)) return memoryText(await b.memory(id));
          if (/^c\d+$/.test(id)) { const around = Math.min(+(a.around ?? 0) || 0, 3); return chunkText(await b.chunk(id, around), around); }
        } catch (e: any) { if (e?.code === "not_found") return "not found"; throw e; }
        return "bad id; use m12 / c345";
      }
      case "hifz_write": case "mem_write": {
        const r = await b.write({
          kind: a.kind, body: String(a.body ?? ""), ...(a.key ? { key: String(a.key) } : {}), ...(a.project ? { project: String(a.project) } : {}),
          ...(a.area != null ? { area: String(a.area) } : {}), ...(a.tags ? { tags: a.tags } : {}), ...(Array.isArray(a.links) ? { links: a.links.map(String) } : {}),
          source: { agent: env.HIFZ_AGENT || undefined, via: "mcp" },
        }, cwd);
        return writeText(r);
      }
      case "hifz_close": case "mem_close": return closeText(await b.close(String(a.id ?? ""), String(a.status ?? "") as Status));
      case "hifz_brief": case "mem_brief":
        return (await b.brief(a.project ? { project: String(a.project), area: String(a.area ?? "") } : { cwd })).text;
      case "hifz_ask": {
        const c = needDaemon(b, "hifz_ask");
        let text = "", done = "", cites: string[] = [];
        for await (const ev of c.ask({ q: String(a.q ?? ""), ...(a.project ? { project: String(a.project) } : { cwd }) }) as AsyncIterable<AskEvent>) {
          if (ev.type === "delta") text += ev.text;
          else if (ev.type === "citations") cites = ev.ids;
          else if (ev.type === "done") done = ev.text;
          else if (ev.type === "error") throw new HifzError("unavailable", ev.error);
        }
        const answer = (done || text).trim() || "(no answer)";
        return cites.length ? `${answer}\ncited: ${cites.join(" ")}` : answer;
      }
      case "agent_run": {
        const c = needDaemon(b, "agent_run");
        let r = await c.createRun({
          agent: a.agent, prompt: String(a.prompt ?? ""), cwd: a.cwd ? String(a.cwd) : cwd, requestedBy: agent, requesterCwd: cwd,
          ...(a.mode ? { mode: a.mode as PermissionMode } : {}), headless: a.headless ?? true, ...(a.model ? { model: String(a.model) } : {}),
          ...(env.HIFZ_RUN_PARENT ? { parentRunId: env.HIFZ_RUN_PARENT } : {}),
        });
        const wait = Math.min(+(a.wait ?? 0) || 0, 600) * 1000, t0 = Date.now();
        while (wait && r.req.headless && (r.status === "running" || r.status === "starting") && Date.now() - t0 < wait) {
          await Bun.sleep(500);
          r = await c.run(r.id);
        }
        if (r.status === "pending_approval") return `${runLine(r)}\nawaiting approval in the hifz app; check with agent_status id=${r.id}`;
        if (wait && r.req.headless) return `${runLine(r)}\n${await tail(b, r.id, 2000)}`;
        return `${runLine(r)}\ncheck with agent_status id=${r.id}`;
      }
      case "agent_status": {
        const c = needDaemon(b, "agent_status");
        const r = await c.run(String(a.id ?? ""));
        return `${runLine(r)}\n${await tail(b, r.id, +(a.tail ?? 2000) || 2000)}`;
      }
      case "agent_list": {
        const c = needDaemon(b, "agent_list");
        const [agents, runs] = await Promise.all([c.agents(), c.runs()]);
        const active = runs.filter((r) => ["pending_approval", "starting", "running"].includes(r.status));
        const recent = runs.filter((r) => !active.includes(r)).slice(0, 5);
        return agentLines(agents) + ([...active, ...recent].length ? "\nruns:\n" + [...active, ...recent].map(runLine).join("\n") : "");
      }
    }
    throw new HifzError("bad_input", `unknown tool ${name}`);
  }

  async function tail(b: Backend, id: string, n: number) {
    const o = await needDaemon(b, "agent_status").runOutput(id);
    const t = o.text.length > n ? "…" + o.text.slice(-n) : o.text;
    return t ? "output:\n" + t : "(no output yet)";
  }

  async function call(name: string, args: any): Promise<Result> {
    try {
      let b = await get();
      try { return { text: await run(name, args ?? {}, b) }; } catch (e) {
        if (!(e instanceof DaemonUnreachable)) throw e;
        backend = null; // daemon went away or restarted with a new token: reconnect (respawn, or fall back to core) once
        b = await get();
        return { text: await run(name, args ?? {}, b) };
      }
    } catch (e: any) {
      return { text: "error: " + (e?.message ?? String(e)), isError: true };
    }
  }

  return { tools: listTools(env), call, backend: get };
}

export async function runMcpServer(o: McpOptions & { input?: AsyncIterable<Uint8Array>; write?: (s: string) => void } = {}) {
  const tools = createTools(o);
  const write = o.write ?? ((s: string) => { process.stdout.write(s); });
  const send = (m: unknown) => write(JSON.stringify(m) + "\n");
  const input = o.input ?? (Bun.stdin.stream() as unknown as AsyncIterable<Uint8Array>);
  const dec = new TextDecoder();
  const pending: Promise<void>[] = [];
  let buf = "";
  const handle = async (msg: any) => {
    const { id, method, params } = msg;
    try {
      if (method === "initialize") {
        const want = params?.protocolVersion;
        send({ jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: "hifz", version: VERSION } } });
      } else if (method === "tools/list") send({ jsonrpc: "2.0", id, result: { tools: tools.tools } });
      else if (method === "tools/call") {
        const r = await tools.call(String(params?.name ?? ""), params?.arguments ?? {});
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }], ...(r.isError ? { isError: true } : {}) } });
      } else if (method === "ping") send({ jsonrpc: "2.0", id, result: {} });
      else send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
    } catch (e: any) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "error: " + (e?.message ?? e) }], isError: true } });
    }
  };
  for await (const chunk of input) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any; try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
      if (msg.id === undefined || msg.id === null) continue; // notification
      const p = handle(msg); // concurrent: a slow hifz_ask doesn't block pings
      pending.push(p);
      p.finally(() => pending.splice(pending.indexOf(p), 1));
    }
  }
  await Promise.all(pending);
}
