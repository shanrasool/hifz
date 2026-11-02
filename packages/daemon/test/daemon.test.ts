import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { HifzEvent, ProcInfo, Run } from "@hifz/core";
import { HifzClient, startDaemon, type CaptureJob, type DaemonHandle } from "../src/index.ts";
import { fakeAdapter, fakeBrains, fakeCore } from "./fakes.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function setup(o: { delegation?: any; capture?: (j: CaptureJob) => Promise<void>; procs?: () => ProcInfo[]; adapter?: any; embedder?: any; home?: string } = {}) {
  const home = o.home ?? mkdtempSync(join(tmpdir(), "hifz-daemon-"));
  const proj = join(home, "proj");
  mkdirSync(join(proj, "api"), { recursive: true });
  const core = fakeCore(home, proj, o.delegation);
  const adapter = o.adapter ?? fakeAdapter();
  const brains = fakeBrains();
  const d: DaemonHandle = await startDaemon({ home, port: 0, core, adapters: [adapter], brains, capture: o.capture, embedder: o.embedder,
    scanProcesses: o.procs ?? (() => []), agentPollMs: 60_000, sessionPollMs: 60_000 });
  const client = new HifzClient(d.url, d.token);
  const events: HifzEvent[] = [];
  const ws = client.events((e) => events.push(e));
  await new Promise((r) => (ws.onopen = r));
  cleanups.push(async () => { ws.close(); await d.stop(); rmQuiet(home); });
  return { home, proj, core, adapter, brains, d, client, events };
}

const waitFor = async <T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 3000): Promise<T> => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await Bun.sleep(20);
  }
};

describe("daemon", () => {
  test("daemon.json written 0600, removed on stop", async () => {
    const { home, d } = await setup();
    const p = join(home, "daemon.json");
    const info = JSON.parse(readFileSync(p, "utf8"));
    expect(info.token).toBe(d.token);
    expect(info.token).toMatch(/^[0-9a-f]{64}$/);
    expect(info.port).toBe(d.port);
    if (process.platform !== "win32") expect(statSync(p).mode & 0o777).toBe(0o600); // no POSIX modes on Windows
    expect(await HifzClient.connect(home)).not.toBeNull();
    await d.stop();
    expect(existsSync(p)).toBe(false);
    expect(await HifzClient.connect(home)).toBeNull();
  });

  test("auth: token, host and origin checks; no CORS headers", async () => {
    const { d } = await setup();
    const h = `/v1/health`;
    expect((await fetch(d.url + h)).status).toBe(401);
    expect((await fetch(d.url + h, { headers: { "x-hifz-token": "nope" } })).status).toBe(401);
    const ok = await fetch(d.url + h, { headers: { "x-hifz-token": d.token } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBeNull();
    expect((await fetch(d.url + h, { headers: { "x-hifz-token": d.token, host: "evil.com" } })).status).toBe(403);
    expect((await fetch(d.url + h, { headers: { "x-hifz-token": d.token, host: `localhost:${d.port}` } })).status).toBe(200);
    expect((await fetch(d.url + h, { headers: { "x-hifz-token": d.token, origin: "https://evil.com" } })).status).toBe(403);
    const pre = await fetch(d.url + "/v1/memories", { method: "OPTIONS", headers: { origin: "https://evil.com" } });
    expect(pre.status).toBe(403);
    expect(pre.headers.get("access-control-allow-origin")).toBeNull();
    // ws needs the token too
    const bad = new WebSocket(d.url.replace("http", "ws") + "/v1/events?token=x");
    await new Promise((r) => { bad.onerror = r; bad.onclose = r; });
    expect(bad.readyState).toBe(WebSocket.CLOSED);
  });

  test("delegation config: get, put persists, auto loosening denied", async () => {
    const { home, client, d } = await setup({ delegation: { allow: [{ from: "*", to: "codex", mode: "auto" }] } });
    const put = (b: unknown) => fetch(d.url + "/v1/config/delegation", { method: "PUT", headers: { "x-hifz-token": d.token, "content-type": "application/json" }, body: JSON.stringify(b) });
    const cur = await (await fetch(d.url + "/v1/config/delegation", { headers: { "x-hifz-token": d.token } })).json();
    expect(cur.maxDepth).toBe(2);
    const next = { ...cur, maxDepth: 1, allow: [...cur.allow, { from: "claude", to: "agy", mode: "accept-edits", sameProject: true }] };
    expect((await put(next)).status).toBe(200);
    expect(JSON.parse(readFileSync(join(home, "delegation.json"), "utf8")).maxDepth).toBe(1);
    expect((await put({ ...next, autoRequiresApproval: false })).status).toBe(403);
    expect((await put({ ...next, allow: [...next.allow, { from: "claude", to: "codex", mode: "auto" }] })).status).toBe(403);
    expect((await put({ ...next, maxDepth: 9 })).status).toBe(400);
    // an existing config.toml auto rule may be kept or removed
    expect((await put({ ...next, allow: next.allow.slice(1) })).status).toBe(200);
    // the policy applies to new runs
    const r = await client.createRun({ agent: "claude", prompt: "x", cwd: home, mode: "default" });
    const child = await client.createRun({ agent: "claude", prompt: "x", cwd: home, parentRunId: r.id });
    await expect(client.createRun({ agent: "claude", prompt: "x", cwd: home, parentRunId: child.id })).rejects.toThrow(/maxDepth 1/);
  });

  test("delegation overlay survives a restart", async () => {
    const first = await setup();
    await fetch(first.d.url + "/v1/config/delegation", { method: "PUT", headers: { "x-hifz-token": first.d.token, "content-type": "application/json" }, body: JSON.stringify({ maxDepth: 0 }) });
    await first.d.stop();
    const again = await setup({ home: first.home });
    expect(again.core.config.delegation.maxDepth).toBe(0);
  });

  test("embedder: background embedPending at start and after writes", async () => {
    const embedder = { id: "fake:e", dims: 2, embed: async (t: string[]) => t.map(() => new Float32Array(2)) };
    let calls = 0;
    const { core, client, events } = await setup({ embedder });
    (core as any).embedPending = async (_e: unknown, prog?: (d: number, t: number) => void) => { calls++; prog?.(1, 1); return 1; };
    await client.write({ key: "k", body: "b", kind: "fact", project: "proj" } as any);
    await waitFor(() => calls >= 1);
    await waitFor(() => events.some((e) => e.type === "index.progress" && e.phase === "embed"));
  });

  test("health, unknown route, method not allowed", async () => {
    const { client, d } = await setup();
    const h = await client.health();
    expect(h.ok).toBe(true);
    expect(h.counts).toEqual({ memories: 0, chunks: 5, docs: 2 });
    expect((await fetch(d.url + "/v1/nope", { headers: { "x-hifz-token": d.token } })).status).toBe(404);
    expect((await fetch(d.url + "/v1/health", { method: "POST", headers: { "x-hifz-token": d.token } })).status).toBe(405);
  });

  test("write → memory.written event, supersede, get, search, close, edit", async () => {
    const { client, events, proj } = await setup();
    const a = await client.write({ kind: "status", body: "phase one", cwd: join(proj, "api") });
    expect(a.memory.project).toBe("demo");
    expect(a.memory.area).toBe("api");
    expect(a.memory.source.via).toBe("http");
    const b = await client.write({ kind: "status", body: "phase two", cwd: join(proj, "api") });
    expect(b.superseded).toBe(a.id);
    await waitFor(() => events.filter((e) => e.type === "memory.written").length === 2);
    const w = events.find((e) => e.type === "memory.written" && e.superseded === a.id);
    expect(w).toBeTruthy();
    const got = await client.memory(b.id);
    expect(got.chain.map((c) => c.id)).toContain(a.id);
    expect((await client.search("phase", { cwd: proj })).map((h) => h.id)).toEqual([b.id]);
    expect((await client.memories({ project: "demo" })).length).toBe(1);
    const closed = await client.close(b.id, "done");
    expect(closed.status).toBe("done");
    await waitFor(() => events.some((e) => e.type === "memory.closed"));
    const edited = await client.edit(a.id, { body: "edited" });
    expect(edited.body).toBe("edited");
    await expect(client.memory("m999")).rejects.toMatchObject({ code: "not_found" });
    await expect(client.write({ kind: "fact", body: "sk-abcdefghijklmnopqrstuvwx" })).rejects.toMatchObject({ code: "secret" });
    await expect(client.write({ kind: "fact", body: " " })).rejects.toMatchObject({ code: "bad_input" });
  });

  test("brief, chunks, projects, reindex, graph, scope", async () => {
    const { client, core, proj } = await setup();
    const b = await client.brief({ cwd: join(proj, "api") });
    expect(b.text).toContain("HIFZ demo/api");
    expect(b.scope).toEqual({ project: "demo", area: "api" });
    expect((await client.brief({ project: "demo" })).text).toContain("HIFZ demo");
    expect((await client.chunk("c7", 9)).rows[0].body).toBe("chunk body 3"); // around capped at 3
    expect((await client.projects())[0].name).toBe("demo");
    expect((await client.reindex({ cwd: "/nowhere" })).seen).toBe(0);
    await client.reindex({ cwd: proj });
    expect(core.reindexed).toEqual([{ project: "demo" }]);
    expect(await client.graph()).toEqual({ nodes: [], edges: [] });
    expect(await client.scope(proj)).toEqual({ project: "demo", area: "" });
  });

  test("run approval: auto mode pends, approve starts headless echo, output + events", async () => {
    const { client, events, proj, adapter } = await setup();
    const r = await client.createRun({ agent: "claude", prompt: "hello", cwd: proj, mode: "auto", headless: true, requestedBy: "codex" });
    expect(r.status).toBe("pending_approval");
    expect(r.depth).toBe(0);
    const started = await client.approve(r.id);
    expect(started.status).toBe("running");
    expect(started.approval?.by).toBe("user");
    const final = await waitFor(async () => { const x = await client.run(r.id); return x.status === "exited" && x; }, 5000);
    expect(final.status).toBe("exited");
    expect(final.exitCode).toBe(0);
    const out = await client.runOutput(r.id);
    expect(out.text).toBe(`ran: hello parent=${r.id}\n`);
    expect(out.done).toBe(true);
    expect((await client.runOutput(r.id, out.offset)).text).toBe("");
    expect(readFileSync(join(final.outputPath), "utf8")).toBe(out.text);
    expect(adapter.launched[0].env).toMatchObject({ HIFZ_RUN_PARENT: r.id, HIFZ_AGENT: "claude" });
    await waitFor(() => events.some((e) => e.type === "run.output" && e.runId === r.id));
    expect(events.some((e) => e.type === "run.created")).toBe(true);
    expect(events.some((e) => e.type === "run.updated" && e.run.status === "exited")).toBe(true);
    await expect(client.approve(r.id)).rejects.toMatchObject({ code: "conflict" });
  });

  test("deny, default mode runs without approval, bad input", async () => {
    const { client, proj } = await setup();
    const r = await client.createRun({ agent: "claude", prompt: "x", cwd: proj, mode: "accept-edits", requestedBy: "codex" });
    expect(r.status).toBe("pending_approval");
    expect((await client.deny(r.id)).status).toBe("denied");
    expect((await client.runs("denied")).map((x) => x.id)).toEqual([r.id]);
    const ok = await client.createRun({ agent: "claude", prompt: "y", cwd: proj, requestedBy: "codex" });
    expect(ok.req.mode).toBe("default");
    expect(ok.status).toBe("running");
    await expect(client.createRun({ agent: "nope" as any, prompt: "y", cwd: proj })).rejects.toMatchObject({ code: "bad_input" });
    await expect(client.createRun({ agent: "claude", prompt: "y", cwd: "/definitely/not/here" })).rejects.toMatchObject({ code: "bad_input" });
    const ui = await client.createRun({ agent: "claude", prompt: "z", cwd: proj, mode: "auto", requestedBy: "ui" });
    expect(ui.status).toBe("pending_approval"); // claiming "ui" is not approval
    expect((await client.approve(ui.id)).status).toBe("running");
  });

  test("depth limit via parentRunId", async () => {
    const { client, proj } = await setup({ delegation: { maxDepth: 1 } });
    const r0 = await client.createRun({ agent: "claude", prompt: "a", cwd: proj, requestedBy: "codex" });
    const r1 = await client.createRun({ agent: "claude", prompt: "b", cwd: proj, requestedBy: "claude", parentRunId: r0.id });
    expect(r1.depth).toBe(1);
    await expect(client.createRun({ agent: "claude", prompt: "c", cwd: proj, requestedBy: "claude", parentRunId: r1.id }))
      .rejects.toMatchObject({ code: "denied" });
    await expect(client.createRun({ agent: "claude", prompt: "c", cwd: proj, parentRunId: "rnope" })).rejects.toMatchObject({ code: "bad_input" });
  });

  test("allow rule pre-approves; sameProject requires matching projects", async () => {
    const { client, proj } = await setup({ delegation: { allow: [
      { from: "codex", to: "claude", mode: "auto" },
      { from: "opencode", to: "claude", mode: "auto", sameProject: true },
    ] } });
    const r = await client.createRun({ agent: "claude", prompt: "a", cwd: proj, mode: "auto", requestedBy: "codex" });
    expect(r.status).toBe("running");
    expect(r.approval).toMatchObject({ by: "policy", rule: "codex->claude:auto" });
    const other = await client.createRun({ agent: "claude", prompt: "a", cwd: proj, mode: "auto", requestedBy: "gemini" });
    expect(other.status).toBe("pending_approval");
    const sp = await client.createRun({ agent: "claude", prompt: "a", cwd: proj, mode: "auto", requestedBy: "opencode", requesterCwd: join(proj, "api") });
    expect(sp.status).toBe("running");
    const sp2 = await client.createRun({ agent: "claude", prompt: "a", cwd: proj, mode: "auto", requestedBy: "opencode", requesterCwd: "/elsewhere" });
    expect(sp2.status).toBe("pending_approval");
  });

  test("interactive run: starting → launch spec → attach → running → stop", async () => {
    const { client, proj } = await setup();
    const r = await client.createRun({ agent: "claude", prompt: "i", cwd: proj, headless: false, requestedBy: "ui" });
    expect(r.status).toBe("starting");
    const spec = await client.launchSpec(r.id);
    expect(spec.cmd).toBe(process.execPath);
    expect(spec.env.HIFZ_RUN_PARENT).toBe(r.id);
    await expect(client.attach(r.id, {} as any)).rejects.toMatchObject({ code: "bad_input" });
    const a = await client.attach(r.id, { terminalId: "t1", pid: 4242 });
    expect(a).toMatchObject({ status: "running", terminalId: "t1", pid: 4242 });
    expect((await client.stop(r.id)).status).toBe("stopped");
  });

  test("stop kills a long headless run", async () => {
    const adapter = fakeAdapter({ launch: (req) => ({ cmd: process.execPath, args: ["-e", "await Bun.sleep(30000)"], env: {}, cwd: req.cwd }) });
    const { client, proj } = await setup({ adapter });
    const r = await client.createRun({ agent: "claude", prompt: "z", cwd: proj, requestedBy: "codex" });
    expect(r.status).toBe("running");
    const s = await client.stop(r.id);
    expect(s.status).toBe("stopped");
  });

  test("agents: live process matching + sessions cache", async () => {
    const procs: ProcInfo[] = [
      { pid: 100, ppid: 1, cpu: 1, rss: 10, etime: "01:00", args: "/usr/bin/fakeclaude --resume", cwd: "/tmp/x" },
      { pid: 101, ppid: 100, cpu: 0, rss: 1, etime: "00:10", args: "node mcp-server" },
      { pid: 200, ppid: 1, cpu: 0, rss: 1, etime: "00:10", args: "vim" },
    ];
    const { client } = await setup({ procs: () => procs });
    const agents = await client.agents(true);
    expect(agents[0]).toMatchObject({ id: "claude", installed: true, version: "1.0" });
    expect(agents[0].live.map((l) => l.pid)).toEqual([100]);
    expect(agents[0].live[0]).toMatchObject({ sessionId: "s1", model: "fake-model", cwd: "/tmp/x" });
    expect(agents[0].live[0].children.map((c) => c.pid)).toEqual([101]);
    const all = await client.sessions({ refresh: true });
    expect(all.map((s) => s.id)).toEqual(["s2", "s1"]);
    expect((await client.sessions({ project: "demo" })).map((s) => s.id)).toEqual(["s1"]);
    expect((await client.sessions({ since: "2026-10-02" })).map((s) => s.id)).toEqual(["s2"]);
  });

  test("agent.updated only on change", async () => {
    let procs: ProcInfo[] = [{ pid: 100, ppid: 1, cpu: 1, rss: 10, etime: "01:00", args: "fakeclaude", cwd: "/tmp/x" }];
    const home = mkdtempSync(join(tmpdir(), "hifz-daemon-"));
    const d = await startDaemon({ home, port: 0, core: fakeCore(home), adapters: [fakeAdapter()], brains: fakeBrains(),
      scanProcesses: () => procs, agentPollMs: 40, sessionPollMs: 60_000 });
    const c = new HifzClient(d.url, d.token);
    const ev: HifzEvent[] = [];
    const ws = c.events((e) => ev.push(e));
    cleanups.push(async () => { ws.close(); await d.stop(); rmQuiet(home); });
    await new Promise((r) => (ws.onopen = r));
    await Bun.sleep(150);
    const n1 = ev.filter((e) => e.type === "agent.updated").length;
    procs = procs.map((p) => ({ ...p, cpu: 50, etime: "01:05" })); // volatile only
    await Bun.sleep(150);
    expect(ev.filter((e) => e.type === "agent.updated").length).toBe(n1);
    procs = [];
    await waitFor(() => ev.filter((e) => e.type === "agent.updated").length > n1);
    const last = ev.filter((e) => e.type === "agent.updated").at(-1) as any;
    expect(last.agents[0].live).toEqual([]);
  });

  test("capture queue dedupes by agent+session and emits inbox.added; inbox accept/reject", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const jobs: CaptureJob[] = [];
    let core!: ReturnType<typeof fakeCore>;
    const capture = async (j: CaptureJob) => {
      jobs.push(j);
      if (jobs.length === 1) await gate;
      core.inbox.add([{ candidate: { kind: "decision", body: `from ${j.sessionId} ${j.transcriptPath}` }, rationale: "r", confidence: 0.9, evidence: "e",
        session: { agent: j.agent, id: j.sessionId, cwd: j.cwd } }]);
    };
    const s = await setup({ capture });
    core = s.core;
    const { client, events, proj } = s;
    expect(await client.capture({ agent: "claude", sessionId: "a", cwd: proj })).toEqual({ queued: true }); // starts running
    await waitFor(() => jobs.length === 1);
    expect(await client.capture({ agent: "claude", sessionId: "b", cwd: proj, transcriptPath: "/t1" })).toEqual({ queued: true });
    expect(await client.capture({ agent: "claude", sessionId: "b", cwd: proj, transcriptPath: "/t2" })).toEqual({ queued: false });
    release();
    await waitFor(() => jobs.length === 2 && events.filter((e) => e.type === "inbox.added").length === 2);
    expect(jobs.map((j) => j.sessionId)).toEqual(["a", "b"]);
    expect(jobs[1].transcriptPath).toBe("/t2");
    const items = await client.inbox();
    expect(items.length).toBe(2);
    const acc = await client.acceptInbox(items[0].id, { key: "k1" });
    expect(acc.memory).toMatchObject({ key: "k1", project: "demo" });
    expect(acc.memory.source).toMatchObject({ via: "inbox", agent: "claude", session: "a" });
    expect((await client.rejectInbox(items[1].id)).ok).toBe(true);
    expect(await client.inbox()).toEqual([]);
    await expect(client.rejectInbox("inope")).rejects.toMatchObject({ code: "not_found" });
    await waitFor(() => events.filter((e) => e.type === "inbox.resolved").length === 2);
  });

  test("capture without capture fn is not queued", async () => {
    const { client, proj } = await setup();
    expect(await client.capture({ agent: "claude", sessionId: "a", cwd: proj })).toEqual({ queued: false });
    await expect(client.capture({ agent: "claude" } as any)).rejects.toMatchObject({ code: "bad_input" });
  });

  test("models + SSE ask", async () => {
    const { client, d, core } = await setup();
    core.write({ kind: "fact", body: "jobs use postgres", project: "demo" });
    const m = await client.models();
    expect(m.providers[0]).toMatchObject({ id: "fake", available: true });
    expect(m.tasks.search).toEqual({ provider: "fake", model: "m1" });
    expect(await client.setModel("search", { provider: "fake", model: "m2" })).toEqual({ provider: "fake", model: "m2" });
    await expect(client.setModel("search", { provider: "nope", model: "x" })).rejects.toMatchObject({ code: "bad_input" });
    await expect(client.setModel("bogus" as any, { provider: "fake", model: "x" })).rejects.toMatchObject({ code: "bad_input" });

    const res = await fetch(d.url + "/v1/ask", { method: "POST", headers: { "x-hifz-token": d.token, "content-type": "application/json" }, body: JSON.stringify({ q: "postgres" }) });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const raw = await res.text();
    expect(raw.startsWith("data: ")).toBe(true);
    const evs = [];
    for await (const e of client.ask({ q: "postgres", project: "demo" })) evs.push(e);
    expect(evs.map((e) => e.type)).toEqual(["status", "delta", "delta", "citations", "done"]);
    expect(evs.at(-1)).toMatchObject({ type: "done", text: "answer for postgres [m1]" });
  });
});

test("an unknown repo becomes a project the first time an agent works in it (when discovery.auto), then gets indexed", async () => {
  const { core, client, home } = await setup();
  const repo = join(home, "other-repo");
  mkdirSync(repo, { recursive: true });
  const registered: string[] = [];
  const base = core.scopeOf;
  core.scopeOf = (cwd) => (registered.includes(cwd) ? { project: "other-repo", area: "" } : base(cwd));
  core.registerCwd = (cwd) => { registered.push(cwd); return { name: "other-repo", root: cwd, discovered: true, docGlobs: [], exclude: [] }; };

  expect(await client.scope(repo)).toEqual({ project: "", area: "" }); // discovery.auto off → never adopted
  core.config.discovery.auto = true;
  expect(await client.scope(repo, { register: false })).toEqual({ project: "", area: "" }); // lookup only
  expect(registered).toEqual([]);
  expect((await client.scope(repo)).project).toBe("other-repo");
  expect(registered).toEqual([repo]);
  await waitFor(() => core.reindexed.some((o: any) => o.project === "other-repo"));
});
