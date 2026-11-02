import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentInfo, HifzEvent, ProcInfo, SessionEvent } from "@hifz/core";
import { HifzClient, startDaemon, type DaemonHandle } from "../src/index.ts";
import { SessionMonitor, activityOf, detect, lessonQuery, stateOf } from "../src/monitor.ts";
import { fakeAdapter, fakeBrains, fakeCore } from "./fakes.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const T = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const tool = (name: string, input: string, s = 5): SessionEvent => ({ t: T(s), type: "tool", name, input, isMem: false });
const res = (text: string, isError: boolean, s = 5): SessionEvent => ({ t: T(s), type: "tool_result", name: "Bash", text, ...(isError ? { isError } : {}) });

describe("detect", () => {
  test("error loop needs 3 failures in a row and clears on success", () => {
    const evs = [tool("Bash", "bun tset"), res("command not found: tset", true), tool("Bash", "bun tset"), res("command not found: tset", true), tool("Bash", "bun tset"), res("command not found: tset", true)];
    const [a] = detect(evs, Date.now());
    expect(a).toMatchObject({ type: "error-loop", severity: "warn", count: 3 });
    expect(a.detail).toContain("Bash: bun tset");
    expect(detect([...evs, tool("Bash", "bun test"), res("ok", false)], Date.now()).some((x) => x.type === "error-loop")).toBe(false);
    expect(detect(evs.slice(0, 4), Date.now())).toEqual([]);
  });
  test("old errors do not alert", () => {
    const evs = [1, 2, 3].flatMap(() => [tool("Bash", "x", 3600), res("boom", true, 3600)]);
    expect(detect(evs, Date.now()).filter((a) => a.type === "error-loop")).toEqual([]);
  });
  test("repeat: same call 4x among the last 12, mem/todo tools ignored", () => {
    const evs = [1, 2, 3, 4].flatMap(() => [tool("Grep", "needle"), res("no matches", false)]);
    expect(detect(evs, Date.now())[0]).toMatchObject({ type: "repeat", count: 4 });
    const todo = [1, 2, 3, 4, 5].map(() => tool("TodoWrite", "same"));
    expect(detect(todo, Date.now())).toEqual([]);
  });
  test("correction only when the latest user message pushes back", () => {
    const u = (text: string): SessionEvent => ({ t: T(5), type: "user", text });
    expect(detect([u("no, don't touch the lockfile")], Date.now())[0]).toMatchObject({ type: "correction", severity: "info" });
    expect(detect([u("why did you delete that?"), u("ok continue")], Date.now())).toEqual([]);
    expect(detect([u("now add tests")], Date.now())).toEqual([]);
  });
  test("secrets in failing commands are redacted", () => {
    const evs = [1, 2, 3].flatMap(() => [tool("Bash", "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456'"), res("401", true)]);
    expect(detect(evs, Date.now())[0].detail).not.toContain("abcdefghijklmnop");
  });
});

describe("state + activity", () => {
  test("states", () => {
    const now = Date.now();
    expect(stateOf([], 0, now, false)).toBe("idle");
    expect(stateOf([tool("Bash", "x", 10)], 0, now, false)).toBe("working");
    expect(stateOf([{ t: T(10), type: "assistant", text: "done" }], 0, now, false)).toBe("waiting");
    expect(stateOf([{ t: T(7200), type: "assistant", text: "done" }], 0, now, false)).toBe("idle");
    expect(stateOf([{ t: T(7200), type: "assistant", text: "done" }], 20, now, false)).toBe("working");
    expect(stateOf([tool("Bash", "x")], 0, now, true)).toBe("stuck");
  });
  test("activity keeps tools, text and errors, drops successful results", () => {
    const a = activityOf([{ t: T(9), type: "user", text: "fix it" }, tool("Edit", "a.ts"), res("ok", false), res("boom", true), { t: T(1), type: "assistant", text: "fixed" }]);
    expect(a.map((x) => x.kind)).toEqual(["user", "tool", "error", "assistant"]);
  });
  test("lessonQuery keeps distinctive words", () => {
    expect(lessonQuery("Bash: bun tset /Users/x/proj\n→ command not found: tset 127")).toBe("bash tset command found");
  });
});

describe("SessionMonitor", () => {
  test("reads incrementally, raises once with matching lessons, clears when fixed", async () => {
    const home = mkdtempSync(join(tmpdir(), "hifz-mon-"));
    const core = fakeCore(home);
    core.write({ kind: "feedback", body: "tset is a typo: the command is bun test", tags: ["lesson"], project: "demo" });
    const feed: SessionEvent[][] = [[1, 2, 3].flatMap(() => [tool("Bash", "bun tset"), res("command not found: tset", true)]), [], [tool("Bash", "bun test"), res("ok", false)]];
    const reads: number[] = [];
    let call = 0;
    const adapter = fakeAdapter({ transcript: async (_s, o) => { reads.push(o?.fromByte ?? 0); const evs = feed[call++] ?? []; return { events: evs, nextByte: (o?.fromByte ?? 0) + evs.length }; } });
    const events: HifzEvent[] = [];
    const search = core.search.bind(core);
    const mon = new SessionMonitor({ core: { search: (q, o) => search(q.split(" ").includes("tset") ? "tset" : q, o) }, adapters: new Map([["claude", adapter]]), emit: (e) => events.push(e) });
    const live = { agent: "claude", pid: 7, cwd: "/tmp/hifz-demo", scope: { project: "demo", area: "" }, sessionId: "s1", children: [], cpu: 0, rss: 0, startedAgo: "1:00" };
    const agents = () => [{ id: "claude", live: [{ ...live }] }] as unknown as AgentInfo[];

    const a1 = agents();
    expect(await mon.observe(a1)).toBe(true);
    expect(a1[0].live[0].state).toBe("stuck");
    expect(mon.alerts).toHaveLength(1);
    expect(mon.alerts[0].lessons[0].body).toContain("bun test");
    expect(mon.lessonHits(mon.alerts[0].lessons[0].id)).toBe(1);
    expect(events.filter((e) => e.type === "alert.raised")).toHaveLength(1);

    const a2 = agents();
    mon.apply(a2); // a fresh scan gets the cached state synchronously
    expect(a2[0].live[0].state).toBe("stuck");
    expect(await mon.observe(a2)).toBe(false); // no transcript file to stat: slow-polled, so this read is throttled
    expect(reads).toEqual([0]);

    const unthrottle = () => { (mon as any).tracks.get("claude:s1").readAt = 0; };
    unthrottle();
    await mon.observe(agents()); // empty read
    unthrottle();
    const a3 = agents();
    expect(await mon.observe(a3)).toBe(true);
    expect(reads).toEqual([0, 6, 6]);
    expect(mon.alerts).toHaveLength(0);
    expect(events.at(-1)).toEqual({ type: "alert.cleared", id: "claude:s1:error-loop" });
    expect(a3[0].live[0].state).toBe("working");
    rmQuiet(home);
  });

  test("dismissed alerts stay dismissed until the detail changes", async () => {
    const home = mkdtempSync(join(tmpdir(), "hifz-mon-"));
    const u = (text: string): SessionEvent => ({ t: T(2), type: "user", text });
    const feed = [[u("no, wrong file")], [u("ok"), u("no, wrong file again")]];
    let call = 0;
    const adapter = fakeAdapter({ transcript: async (_s, o) => ({ events: feed[call++] ?? [], nextByte: (o?.fromByte ?? 0) + 1 }) });
    const mon = new SessionMonitor({ core: fakeCore(home), adapters: new Map([["claude", adapter]]), emit: () => {} });
    const agents = () => [{ id: "claude", live: [{ agent: "claude", pid: 7, cwd: "/x", scope: { project: "", area: "" }, sessionId: "s1", children: [], cpu: 0, rss: 0, startedAgo: "" }] }] as unknown as AgentInfo[];
    await mon.observe(agents());
    expect(mon.dismiss("claude:s1:correction")).toBe(true);
    (mon as any).tracks.get("claude:s1").readAt = 0;
    await mon.observe(agents());
    expect(mon.alerts.map((a) => a.detail)).toEqual(["no, wrong file again"]);
    rmQuiet(home);
  });
});

describe("daemon routes", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

  async function setup(procs: ProcInfo[], kills: [number, string][] = []) {
    const home = mkdtempSync(join(tmpdir(), "hifz-mon-d-"));
    mkdirSync(join(home, "proj"), { recursive: true });
    const core = fakeCore(home, join(home, "proj"));
    const evs = [1, 2, 3].flatMap(() => [tool("Bash", "make deploy"), res("permission denied", true)]);
    const adapter = fakeAdapter({ transcript: async (_s, o) => ({ events: (o?.fromByte ?? 0) === 0 ? evs : [], nextByte: evs.length }) });
    const d: DaemonHandle = await startDaemon({ home, port: 0, core, adapters: [adapter], brains: fakeBrains(), scanProcesses: () => procs,
      agentPollMs: 60_000, sessionPollMs: 60_000, killProcess: (pid, sig) => { kills.push([pid, sig]); }, killGraceMs: 10 });
    cleanups.push(async () => { await d.stop(); rmQuiet(home); });
    return { home, core, d, client: new HifzClient(d.url, d.token) };
  }
  const http = (d: DaemonHandle, method: string, path: string) => fetch(d.url + path, { method, headers: { "x-hifz-token": d.token } }).then(async (r) => ({ status: r.status, body: await r.json() as any }));

  test("agents carry state/activity/alerts; alerts + transcript routes", async () => {
    const { d } = await setup([{ pid: 4242, ppid: 1, cpu: 0, rss: 1, etime: "1:00", args: "fakeclaude", cwd: "/tmp/hifz-demo" }]);
    const agents = (await http(d, "GET", "/v1/agents?refresh=1")).body;
    const l = agents[0].live[0];
    expect(l).toMatchObject({ pid: 4242, sessionId: "s1", state: "stuck", alerts: ["claude:s1:error-loop"] });
    expect(l.activity.at(-1)).toMatchObject({ kind: "error" });
    const alerts = (await http(d, "GET", "/v1/alerts")).body;
    expect(alerts[0]).toMatchObject({ id: "claude:s1:error-loop", pid: 4242, count: 3 });
    const tr = (await http(d, "GET", "/v1/sessions/claude/s1/transcript?tail=2")).body;
    expect(tr.events).toHaveLength(2);
    expect(tr.live).toMatchObject({ pid: 4242, state: "stuck" });
    expect((await http(d, "GET", "/v1/sessions/claude/s1/transcript?since=6")).body.events).toEqual([]);
    expect((await http(d, "POST", `/v1/alerts/${encodeURIComponent("claude:s1:error-loop")}/dismiss`)).body).toEqual({ ok: true });
    expect((await http(d, "GET", "/v1/alerts")).body).toEqual([]);
    expect((await http(d, "GET", "/v1/sessions/nope/s1/transcript")).status).toBe(400);
  });

  test("stop only signals pids the watcher knows as agents", async () => {
    const kills: [number, string][] = [];
    const { d } = await setup([{ pid: 4242, ppid: 1, cpu: 0, rss: 1, etime: "1:00", args: "fakeclaude", cwd: "/tmp/hifz-demo" }], kills);
    await http(d, "GET", "/v1/agents?refresh=1");
    expect((await http(d, "POST", "/v1/agents/claude/1/stop")).status).toBe(404);
    expect((await http(d, "POST", "/v1/agents/claude/4242/stop")).body).toMatchObject({ ok: true, pid: 4242, signal: "SIGTERM" });
    expect(kills).toEqual([[4242, "SIGTERM"]]);
  });

  test("lessons route lists feedback tagged lesson", async () => {
    const { d, core } = await setup([]);
    core.write({ kind: "feedback", body: "run the linter before pushing", tags: ["lesson"] });
    core.write({ kind: "feedback", body: "plain feedback" });
    const list = (await http(d, "GET", "/v1/lessons")).body;
    expect(list.map((m: any) => m.body)).toEqual(["run the linter before pushing"]);
    expect(list[0].hits).toBe(0);
    expect((await http(d, "POST", "/v1/lessons/review")).body).toEqual({ queued: 0 }); // no capture worker
  });
});
