// hifz daemon: the single writer. Bun HTTP + WebSocket on 127.0.0.1, every route of docs/api.md.
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { randomBytes, timingSafeEqual } from "crypto";
import type { Server, ServerWebSocket } from "bun";
import { HifzError } from "@hifz/core";
import { LESSON_TAG } from "@hifz/core";
import type { AskEvent, HifzConfig, HifzEvent, Kind, ModelChoice, RunStatus, Scope, SearchOpts, SessionSummary, Status, WriteInput } from "@hifz/core";
import { StateDb } from "./state.ts";
import { RunManager } from "./runs.ts";
import { AgentWatcher, SessionCache } from "./agents.ts";
import { CaptureQueue } from "./capture.ts";
import { SessionMonitor } from "./monitor.ts";
import { lsofCwds } from "./procs.ts";
import { MODEL_TASKS, VERSION, type DaemonHandle, type DaemonInfo, type DaemonOptions, type ModelTask } from "./types.ts";

type Ctx = { req: Request; url: URL; q: URLSearchParams; p: Record<string, string>; body: () => Promise<any> };
type Handler = (c: Ctx) => unknown | Promise<unknown>;

const STATUS_OF: Record<HifzError["code"], number> = { bad_input: 400, secret: 422, not_found: 404, conflict: 409, unavailable: 503, denied: 403 };
const NO_STORE = { "cache-control": "no-store" };
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...NO_STORE } });
const fail = (status: number, error: string, code?: string) => json(code ? { error, code } : { error }, status);
const num = (v: string | null | undefined) => (v == null || v === "" || !Number.isFinite(+v) ? undefined : +v);
const str = (v: string | null) => v || undefined;

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function pidAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
}

export async function startDaemon(opts: DaemonOptions): Promise<DaemonHandle> {
  const { home, core, brains } = opts;
  mkdirSync(home, { recursive: true });
  const infoPath = join(home, "daemon.json");
  if (existsSync(infoPath)) {
    try {
      const old = JSON.parse(readFileSync(infoPath, "utf8")) as DaemonInfo;
      if (old.pid && old.pid !== process.pid && pidAlive(old.pid)) throw new HifzError("conflict", `hifz daemon already running (pid ${old.pid}, port ${old.port})`);
    } catch (e) { if (e instanceof HifzError) throw e; }
  }

  const token = randomBytes(32).toString("hex");
  const started = Date.now();
  const state = new StateDb(join(home, "state.db"));
  const lookup = (cwd: string): Scope => { try { return cwd ? core.scopeOf(cwd) : { project: "", area: "" }; } catch { return { project: "", area: "" }; } };
  // a repo an agent works in (or writes from) becomes a project the first time we see it: registered, then indexed in the background
  const scopeOf = (cwd: string): Scope => {
    const s = lookup(cwd);
    if (s.project || !cwd || !core.config.discovery.auto) return s;
    let p: { name: string } | null = null;
    try { p = core.registerCwd?.(cwd) ?? null; } catch {}
    if (!p) return s;
    const name = p.name;
    setTimeout(() => {
      if (stopping) return;
      try { core.reindex({ project: name }); emit({ type: "index.progress", phase: "docs", done: 1, total: 1 }); scheduleEmbed(); } catch {}
    }, 0);
    return lookup(cwd);
  };
  let server: Server<unknown>;
  const emit = (e: HifzEvent) => { try { server?.publish("events", JSON.stringify(e)); } catch {} };

  const adapters = new Map(opts.adapters.map((a) => [a.id as string, a]));
  const runs = new RunManager({ home, config: () => core.config, state, adapters, scopeOf, emit });
  const monitor = new SessionMonitor({ core, adapters, emit, sessionInfo: (agent, id) => state.session(agent, id) });
  const watcher = new AgentWatcher({ enrich: (agents) => monitor.apply(agents),
    adapters: opts.adapters, scanProcesses: opts.scanProcesses, scopeOf, resolveCwds: lsofCwds,
    runningRuns: () => runs.list("running"), onProcs: (pids) => runs.reapInteractive(pids), wiringTtlMs: opts.wiringTtlMs ?? 60_000,
  });
  const sessions = new SessionCache(opts.adapters, state);
  const capture = opts.capture ? new CaptureQueue(opts.capture, core.inbox, (items) => emit({ type: "inbox.added", items }),
    (res) => { emit({ type: "memory.written", memory: res.memory, superseded: res.superseded }); scheduleEmbed(); }) : null;

  // delegation edits from the app persist in $HIFZ_HOME/delegation.json over config.toml
  const delegationPath = join(home, "delegation.json");
  const MODES = ["default", "plan", "accept-edits", "auto"];
  const checkDelegation = (b: any): HifzConfig["delegation"] => {
    const cur = core.config.delegation;
    if (!b || typeof b !== "object") throw new HifzError("bad_input", "body must be a delegation policy");
    const maxDepth = b.maxDepth ?? cur.maxDepth, defaultMode = b.defaultMode ?? cur.defaultMode, allow = b.allow ?? cur.allow;
    if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 5) throw new HifzError("bad_input", "maxDepth: integer 0..5");
    if (!MODES.includes(defaultMode)) throw new HifzError("bad_input", `defaultMode: ${MODES.join("|")}`);
    if (!Array.isArray(allow) || allow.some((a: any) => typeof a?.from !== "string" || typeof a?.to !== "string" || !MODES.includes(a?.mode)))
      throw new HifzError("bad_input", "allow: [{from, to, mode, sameProject?}]");
    // the token is readable by every local agent, so nothing reachable over HTTP may loosen auto-mode approval;
    // that stays a config.toml edit by the user
    const autoRequiresApproval = b.autoRequiresApproval ?? cur.autoRequiresApproval;
    if (autoRequiresApproval !== cur.autoRequiresApproval) throw new HifzError("denied", "autoRequiresApproval can only be changed in config.toml");
    const fresh = allow.filter((a: any) => !cur.allow.some((c) => c.from === a.from && c.to === a.to && c.mode === a.mode && !!c.sameProject === !!a.sameProject));
    if (fresh.some((a: any) => a.mode === "auto")) throw new HifzError("denied", "pre-approving auto mode can only be done in config.toml");
    return { maxDepth, defaultMode, autoRequiresApproval, allow: allow.map((a: any) => ({ from: a.from, to: a.to, mode: a.mode, ...(a.sameProject ? { sameProject: true } : {}) })) };
  };
  try {
    if (existsSync(delegationPath)) Object.assign(core.config.delegation, checkDelegation(JSON.parse(readFileSync(delegationPath, "utf8"))));
  } catch {} // a bad overlay falls back to config.toml

  let stopping: Promise<void> | null = null;
  // background embedding for hybrid search; coalesces bursts, and an unreachable embedder only delays vector recall
  let embedding: Promise<void> | null = null, embedAgain = false;
  const scheduleEmbed = () => {
    const e = opts.embedder;
    if (!e || stopping) return;
    if (embedding) { embedAgain = true; return; }
    embedding = (async () => {
      do {
        embedAgain = false;
        await core.embedPending(e, (done, total) => { if (total) emit({ type: "index.progress", phase: "embed", done, total }); }).catch(() => {});
      } while (embedAgain && !stopping);
      embedding = null;
    })();
  };

  const pollAgents = async (force = false) => {
    const changed = await watcher.poll(force);
    const observed = await monitor.observe(watcher.agents).catch(() => false);
    if (changed || observed) emit({ type: "agent.updated", agents: watcher.agents });
  };
  const liveOf = (agent: string, pid: number) => watcher.agents.find((a) => a.id === agent)?.live.find((l) => l.pid === pid);
  const kill = opts.killProcess ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));

  // transcript of any session (live or past) for the app's session view; no `since` = the tail only
  const transcript = async (agent: string, id: string, q: URLSearchParams) => {
    const adapter = adapters.get(agent);
    if (!adapter) throw new HifzError("bad_input", `unknown agent '${agent}'`);
    const live = watcher.agents.find((a) => a.id === agent)?.live.find((l) => l.sessionId === id);
    const cached = state.session(agent, id);
    const cwd = live?.cwd ?? cached?.cwd ?? q.get("cwd") ?? "";
    const path = live?.transcriptPath ?? cached?.transcriptPath;
    const s = { ...(cached ?? { agent, id, cwd, scope: scopeOf(cwd), started: "", turns: 0, toolCalls: 0, memReads: 0, memWrites: [] }),
      ...(path ? { transcriptPath: path } : {}) } as SessionSummary;
    const since = num(q.get("since"));
    const tail = Math.max(1, Math.min(num(q.get("tail")) ?? 200, 2000));
    let from = since ?? 0;
    if (since === undefined && path?.endsWith(".jsonl")) { try { from = Math.max(0, Bun.file(path).size - (1 << 20)); } catch {} }
    const r = await adapter.transcript(s, { fromByte: from });
    return { events: since === undefined ? r.events.slice(-tail) : r.events, next: r.nextByte, title: live?.title ?? cached?.title ?? "",
      live: live ? { pid: live.pid, state: live.state ?? null, runId: live.runId ?? null } : null };
  };

  const lessons = () => core.listMemories({ kind: "feedback", status: "active", limit: 100_000 })
    .filter((m) => m.tags.includes(LESSON_TAG))
    .map((m) => ({ ...m, hits: monitor.lessonHits(m.id) }))
    .sort((a, b) => b.updated.localeCompare(a.updated));

  const memoryCounts = () => {
    let docs = 0, chunks = 0;
    for (const p of core.projects()) { docs += p.counts?.docs ?? 0; chunks += p.counts?.chunks ?? 0; }
    return { memories: core.listMemories({ status: "active", limit: 1_000_000 }).length, chunks, docs };
  };

  const write = (input: WriteInput & { cwd?: string }, viaDefault: string) => {
    const { cwd, ...rest } = input;
    if (!rest || typeof rest !== "object") throw new HifzError("bad_input", "body must be a WriteInput object");
    const res = core.write({ ...rest, source: { via: viaDefault, ...(rest.source ?? {}) } }, cwd ? scopeOf(cwd) : undefined);
    emit({ type: "memory.written", memory: res.memory, superseded: res.superseded });
    scheduleEmbed();
    return res;
  };

  const ask = (c: Ctx, b: { q?: string; project?: string; model?: ModelChoice; cwd?: string }) => {
    if (!b?.q || typeof b.q !== "string") throw new HifzError("bad_input", "q required");
    const choice = b.model?.provider ? b.model : brains.choice("search");
    const brain = brains.get(choice.provider);
    if (!brain) throw new HifzError(choice.provider === "auto" ? "unavailable" : "bad_input", choice.provider === "auto"
      ? "no LLM available for hifz_ask: install the claude or opencode CLI, or set [models.search] in config.toml"
      : `unknown provider '${choice.provider}'`);
    const ac = new AbortController();
    c.req.signal.addEventListener("abort", () => ac.abort());
    const here = b.cwd ? scopeOf(b.cwd) : b.project ? { project: b.project, area: "" } : undefined;
    const enc = new TextEncoder();
    let keepalive: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        const send = (ev: AskEvent) => { try { ctl.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`)); } catch {} };
        keepalive = setInterval(() => { try { ctl.enqueue(enc.encode(": keepalive\n\n")); } catch {} }, 15_000);
        const t0 = Date.now();
        let sawEnd = false;
        try {
          for await (const ev of brain.ask({ q: b.q!, model: choice.model, ...(b.project ? { project: b.project } : {}) },
            { core, mcpCommand: opts.mcpCommand ?? ["hifz", "mcp"], here, signal: ac.signal })) {
            send(ev);
            if (ev.type === "done" || ev.type === "error") sawEnd = true;
            if (ac.signal.aborted) break;
          }
          if (!sawEnd) send({ type: "done", text: "", ms: Date.now() - t0 });
        } catch (e: any) {
          send({ type: "error", error: String(e?.message ?? e) });
        } finally {
          clearInterval(keepalive);
          try { ctl.close(); } catch {}
        }
      },
      cancel() { clearInterval(keepalive); ac.abort(); },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "x-accel-buffering": "no", ...NO_STORE } });
  };

  const acceptInbox = (id: string, edits?: Partial<WriteInput>) => {
    const item = core.inbox.list().find((i) => i.id === id);
    if (!item) throw new HifzError("not_found", `inbox item ${id} not found`);
    const source = { agent: item.session.agent, session: item.session.id, ...(item.candidate.source ?? {}), via: "inbox" };
    const res = write({ ...item.candidate, ...(edits ?? {}), source, cwd: item.session.cwd }, "inbox");
    core.inbox.remove(id);
    emit({ type: "inbox.resolved", id, accepted: true });
    return res;
  };

  const routes: [string, string, Handler][] = [
    // memory & search
    ["GET", "/v1/health", () => ({ ok: true, version: VERSION, uptimeMs: Date.now() - started, counts: memoryCounts() })],
    ["POST", "/v1/shutdown", () => {
      if (!opts.onShutdown) throw new HifzError("unavailable", "this daemon can't be stopped over the API");
      setTimeout(opts.onShutdown, 20); // answer first
      return { ok: true, pid: process.pid };
    }],
    ["GET", "/v1/scope", ({ q }) => (q.get("register") === "0" ? lookup : scopeOf)(q.get("cwd") ?? "")],
    ["GET", "/v1/search", ({ q }) => {
      const mode = q.get("mode");
      if (mode && mode !== "keyword" && mode !== "hybrid") throw new HifzError("bad_input", "mode: keyword|hybrid");
      const cwd = q.get("cwd");
      const o: SearchOpts = {
        project: str(q.get("project")), area: str(q.get("area")), kind: str(q.get("kind")) as Kind | undefined,
        limit: Math.min(num(q.get("limit")) ?? 8, 50), docs: q.get("docs") !== "0", mode: (mode as SearchOpts["mode"]) ?? undefined,
        ...(cwd ? { here: scopeOf(cwd) } : {}),
      };
      return core.search(q.get("q") ?? "", o);
    }],
    ["GET", "/v1/memories", ({ q }) => core.listMemories({
      project: str(q.get("project")), kind: str(q.get("kind")) as Kind | undefined,
      status: (str(q.get("status")) ?? "active") as Status, limit: num(q.get("limit")),
    })],
    ["GET", "/v1/memories/:id", ({ p }) => core.getMemory(p.id) ?? notFound(`memory ${p.id}`)],
    ["POST", "/v1/memories", async ({ body }) => write(await body(), "http")],
    ["POST", "/v1/memories/:id/close", async ({ p, body }) => {
      const b = await body();
      const memory = core.close(p.id, b?.status);
      emit({ type: "memory.closed", memory });
      return memory;
    }],
    ["PATCH", "/v1/memories/:id", async ({ p, body }) => {
      const b = await body() ?? {};
      const patch: Record<string, unknown> = {};
      for (const k of ["body", "tags", "links", "area"]) if (b[k] !== undefined) patch[k] = b[k];
      const memory = core.edit(p.id, patch);
      emit({ type: "memory.written", memory, superseded: null });
      return memory;
    }],
    ["GET", "/v1/chunks/:id", ({ p, q }) => core.getChunk(p.id, Math.max(0, Math.min(num(q.get("around")) ?? 0, 3))) ?? notFound(`chunk ${p.id}`)],
    ["GET", "/v1/brief", ({ q }) => {
      const cwd = q.get("cwd");
      const scope = cwd ? scopeOf(cwd) : { project: q.get("project") ?? "", area: q.get("area") ?? "" };
      return { text: core.brief(scope), scope };
    }],
    ["GET", "/v1/projects", () => core.projects()],
    ["POST", "/v1/reindex", async ({ body }) => {
      const b = (await body()) ?? {};
      let project: string | undefined = b.project || undefined;
      if (!project && b.cwd) {
        project = scopeOf(b.cwd).project;
        if (!project) return { seen: 0, changed: 0, removed: 0, memories: 0, embedded: 0, ms: 0 }; // outside every project
      }
      emit({ type: "index.progress", phase: "docs", done: 0, total: 1 });
      const res = core.reindex({ ...(project ? { project } : {}), ...(b.full ? { full: true } : {}) });
      emit({ type: "index.progress", phase: "docs", done: 1, total: 1 });
      scheduleEmbed();
      return res;
    }],
    ["GET", "/v1/graph", ({ q }) => core.graph(str(q.get("project")))],

    // agents & runs
    ["GET", "/v1/agents", async ({ q }) => {
      if (q.get("refresh") === "1" || !watcher.agents.length) await pollAgents(q.get("refresh") === "1");
      return watcher.agents;
    }],
    ["GET", "/v1/sessions/:agent/:id/transcript", ({ p, q }) => transcript(p.agent, p.id, q)],
    ["POST", "/v1/agents/:agent/:pid/stop", async ({ p }) => {
      const pid = Number(p.pid);
      const l = Number.isInteger(pid) ? liveOf(p.agent, pid) : undefined;
      // only processes the watcher identified as agents, never an arbitrary pid
      if (!l) throw new HifzError("not_found", `no live ${p.agent} process ${p.pid}`);
      if (l.runId) await runs.stop(l.runId).catch(() => {});
      try { kill(pid, "SIGTERM"); } catch (e: any) { if (e?.code !== "ESRCH") throw new HifzError("denied", `can't stop pid ${pid}: ${e?.message ?? e}`); }
      setTimeout(() => { try { if (pidAlive(pid)) kill(pid, "SIGKILL"); } catch {} pollAgents(true).catch(() => {}); }, opts.killGraceMs ?? 5000);
      return { ok: true, pid, signal: "SIGTERM", runId: l.runId ?? null };
    }],
    ["GET", "/v1/alerts", () => monitor.alerts],
    ["POST", "/v1/alerts/:id/dismiss", ({ p }) => ({ ok: monitor.dismiss(p.id) })],
    ["GET", "/v1/lessons", () => lessons()],
    ["POST", "/v1/lessons/review", async ({ body }) => {
      // re-read sessions that raised alerts (or the given one) with the lesson-focused capture prompt
      const b = (await body()) ?? {};
      if (!capture || core.config.capture?.enabled === false) return { queued: 0 };
      const jobs = b.agent && b.sessionId ? [{ agent: String(b.agent), sessionId: String(b.sessionId), cwd: String(b.cwd ?? "") }]
        : [...new Map(monitor.history.map((a) => [`${a.agent}:${a.sessionId}`, { agent: a.agent, sessionId: a.sessionId, cwd: a.cwd }])).values()].slice(-10);
      let queued = 0;
      for (const j of jobs) if (j.cwd && capture.push({ ...j, mode: "lessons" })) queued++;
      return { queued };
    }],
    ["GET", "/v1/sessions", async ({ q }) => {
      if (q.get("refresh") === "1" || !sessions.lastRefresh) await sessions.refresh();
      return state.sessions({ project: str(q.get("project")), agent: str(q.get("agent")), since: str(q.get("since")), limit: num(q.get("limit")) });
    }],
    ["POST", "/v1/runs", async ({ body }) => runs.create(await body())],
    ["GET", "/v1/runs", ({ q }) => runs.list(str(q.get("status")) as RunStatus | undefined)],
    ["GET", "/v1/runs/:id", ({ p }) => runs.get(p.id)],
    ["GET", "/v1/runs/:id/output", ({ p, q }) => runs.output(p.id, num(q.get("since")) ?? 0)],
    ["GET", "/v1/runs/:id/launch", ({ p }) => runs.launchSpec(p.id)],
    ["POST", "/v1/runs/:id/approve", ({ p }) => runs.approve(p.id)],
    ["POST", "/v1/runs/:id/deny", ({ p }) => runs.deny(p.id)],
    ["POST", "/v1/runs/:id/stop", ({ p }) => runs.stop(p.id)],
    ["POST", "/v1/runs/:id/attach", async ({ p, body }) => runs.attach(p.id, await body())],

    // intelligence
    ["GET", "/v1/models", async () => ({
      providers: await Promise.all(brains.list().map((b) => b.info().catch((e: any) =>
        ({ id: b.id, kind: b.kind, label: b.id, available: false, models: [], error: String(e?.message ?? e) })))),
      tasks: Object.fromEntries(MODEL_TASKS.map((t) => [t, brains.choice(t)])),
    })],
    ["PUT", "/v1/models/:task", async ({ p, body }) => {
      const task = p.task as ModelTask;
      if (!MODEL_TASKS.includes(task)) throw new HifzError("bad_input", `task: ${MODEL_TASKS.join("|")}`);
      const b = await body();
      const auto = b?.provider === "auto";
      if (typeof b?.provider !== "string" || typeof b?.model !== "string" || (!b.model && !auto)) throw new HifzError("bad_input", "{provider, model} required");
      if (!auto && !brains.get(b.provider)) throw new HifzError("bad_input", `unknown provider '${b.provider}'`);
      brains.setChoice(task, { provider: b.provider, model: b.model });
      return brains.choice(task);
    }],
    ["GET", "/v1/config/delegation", () => core.config.delegation],
    ["PUT", "/v1/config/delegation", async ({ body }) => {
      const next = checkDelegation(await body());
      writeFileSync(delegationPath, JSON.stringify(next, null, 2));
      Object.assign(core.config.delegation, next);
      return core.config.delegation;
    }],
    ["POST", "/v1/ask", async (c) => ask(c, await c.body())],
    ["GET", "/v1/inbox", () => core.inbox.list()],
    ["POST", "/v1/inbox/:id/accept", async ({ p, body }) => acceptInbox(p.id, (await body())?.edits)],
    ["POST", "/v1/inbox/:id/reject", ({ p }) => {
      if (!core.inbox.remove(p.id)) throw new HifzError("not_found", `inbox item ${p.id} not found`);
      emit({ type: "inbox.resolved", id: p.id, accepted: false });
      return { ok: true };
    }],
    ["POST", "/v1/capture", async ({ body }) => {
      const b = await body();
      if (!b?.agent || !b?.sessionId || !b?.cwd) throw new HifzError("bad_input", "{agent, sessionId, cwd} required");
      if (!capture || core.config.capture?.enabled === false) return { queued: false };
      return { queued: capture.push({ agent: String(b.agent), sessionId: String(b.sessionId), cwd: String(b.cwd),
        ...(b.transcriptPath ? { transcriptPath: String(b.transcriptPath) } : {}) }) };
    }],
  ];
  const compiled = routes.map(([m, path, h]) => {
    const names: string[] = [];
    const rx = new RegExp("^" + path.replace(/:(\w+)/g, (_, n) => { names.push(n); return "([^/]+)"; }) + "$");
    return { m, rx, names, h };
  });

  let okHost = new Set<string>();
  const localOrigin = (o: string) => okHost.has(o.replace(/^https?:\/\//, "")) || /^(tauri:\/\/localhost|https?:\/\/tauri\.localhost)$/.test(o);

  const serve = (port: number) => Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 255,
    maxRequestBodySize: 8 << 20,
    async fetch(req, srv) {
      const url = new URL(req.url);
      // DNS rebinding + cross-site: Host must be ours, Origin (if any) local, token always. Never any CORS headers.
      if (!okHost.has(req.headers.get("host") ?? "")) return fail(403, "bad host");
      const origin = req.headers.get("origin");
      if (origin && !localOrigin(origin)) return fail(403, "bad origin");
      if (url.pathname === "/v1/events") {
        if (!safeEqual(url.searchParams.get("token") ?? req.headers.get("x-hifz-token") ?? "", token)) return fail(401, "bad token");
        return srv.upgrade(req, { data: undefined }) ? undefined : fail(400, "websocket upgrade required");
      }
      if (!safeEqual(req.headers.get("x-hifz-token") ?? "", token)) return fail(401, "bad token");

      let pathMatched = false;
      for (const r of compiled) {
        const m = url.pathname.match(r.rx);
        if (!m) continue;
        pathMatched = true;
        if (r.m !== req.method) continue;
        const p: Record<string, string> = {};
        r.names.forEach((n, i) => (p[n] = decodeURIComponent(m[i + 1])));
        const body = async () => {
          const t = await req.text();
          if (!t.trim()) return undefined;
          try { return JSON.parse(t); } catch { throw new HifzError("bad_input", "invalid JSON body"); }
        };
        try {
          const out = await r.h({ req, url, q: url.searchParams, p, body });
          return out instanceof Response ? out : json(out ?? null);
        } catch (e: any) {
          const code = e?.code as HifzError["code"] | undefined;
          if (code && code in STATUS_OF) return fail(STATUS_OF[code], String(e.message), code);
          return fail(500, String(e?.message ?? e));
        }
      }
      return pathMatched ? fail(405, "method not allowed") : fail(404, "not found");
    },
    websocket: {
      open(ws: ServerWebSocket<unknown>) { ws.subscribe("events"); },
      message() {}, // server → client only
      close(ws: ServerWebSocket<unknown>) { ws.unsubscribe("events"); },
    },
  });
  const wanted = opts.port ?? core.config.daemon?.port ?? 4848;
  try { server = serve(wanted); } catch (e) {
    // the default port is taken (another HIFZ_HOME's daemon, some other app): any free port works, clients read daemon.json.
    // An explicitly requested port (--port) stays an error.
    if (opts.port !== undefined) throw e;
    server = serve(0);
  }
  const port = server.port!;
  okHost = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const info: DaemonInfo = { port, pid: process.pid, token, version: VERSION };
  writeFileSync(infoPath, JSON.stringify(info), { mode: 0o600 });
  chmodSync(infoPath, 0o600);

  const agentTimer = setInterval(() => { pollAgents().catch(() => {}); }, opts.agentPollMs ?? 3000);
  const sessionTimer = setInterval(() => { sessions.refresh().catch(() => {}); }, opts.sessionPollMs ?? 60_000);
  pollAgents().catch(() => {});
  sessions.refresh().catch(() => {});
  scheduleEmbed();
  const stop = () => (stopping ??= (async () => {
    clearInterval(agentTimer);
    clearInterval(sessionTimer);
    await runs.stopAll();
    server.stop(true);
    if (capture) await Promise.race([capture.idle().catch(() => {}), Bun.sleep(5000)]); // let a running capture finish briefly
    if (embedding) await Promise.race([embedding, Bun.sleep(5000)]);
    state.close();
    try {
      const cur = JSON.parse(readFileSync(infoPath, "utf8")) as DaemonInfo;
      if (cur.token === token) unlinkSync(infoPath);
    } catch {}
  })());

  return { url: `http://127.0.0.1:${port}`, port, token, stop };
}

function notFound(what: string): never { throw new HifzError("not_found", `${what} not found`); }
