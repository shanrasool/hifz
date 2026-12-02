import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { HifzClient, startDaemon } from "@hifz/daemon";
import { createTools, TOOLS } from "../src/index.ts";
import { fakeAdapter, fakeBrains, fakeCore } from "../../daemon/test/fakes.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const FIXTURE = join(import.meta.dir, "fixtures/server.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function tmpHome() {
  const home = mkdtempSync(join(tmpdir(), "hifz-mcp-"));
  const proj = join(home, "proj");
  mkdirSync(join(proj, "api"), { recursive: true });
  cleanups.push(() => rmQuiet(home));
  return { home, proj };
}

// spawn the stdio server; rpc() sends one request and resolves with the response of the same id
function spawnServer(env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, FIXTURE], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, ...env } });
  const waiting = new Map<number, (m: any) => void>();
  const all: any[] = [];
  (async () => {
    let buf = "";
    const dec = new TextDecoder();
    for await (const c of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(c, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        all.push(m);
        waiting.get(m.id)?.(m);
      }
    }
  })();
  let n = 0;
  const raw = (line: string) => { proc.stdin.write(line + "\n"); proc.stdin.flush(); };
  const rpc = (method: string, params?: any): Promise<any> => {
    const id = ++n;
    const p = new Promise((r) => waiting.set(id, r));
    raw(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return p;
  };
  const tool = async (name: string, args: any = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { text: r.result.content[0].text as string, isError: !!r.result.isError };
  };
  cleanups.push(async () => { proc.stdin.end(); proc.kill(); await proc.exited; });
  return { proc, rpc, raw, tool, all };
}

describe("mcp stdio", () => {
  test("protocol: initialize negotiation, tools/list, ping, notifications, unknown method", async () => {
    const { home, proj } = tmpHome();
    const s = spawnServer({ HIFZ_HOME: home, HIFZ_CWD: proj, FAKE_PROJ: proj });
    const init = await s.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "hifz" } });
    expect((await s.rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-06-18");
    s.raw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    s.raw("not json");
    const list = await s.rpc("tools/list");
    const names = list.result.tools.map((t: any) => t.name);
    expect(names).toEqual(["hifz_search", "hifz_get", "hifz_write", "hifz_close", "hifz_brief", "hifz_ask", "agent_run", "agent_status", "agent_list"]);
    const withAliases = spawnServer({ HIFZ_HOME: home, HIFZ_CWD: proj, FAKE_PROJ: proj, HIFZ_MEM_ALIASES: "1" });
    const aliased = await withAliases.rpc("tools/list");
    expect(aliased.result.tools.map((t: any) => t.name).slice(9)).toEqual(["mem_search", "mem_get", "mem_write", "mem_close", "mem_brief"]);
    const legacy = aliased.result.tools.find((t: any) => t.name === "mem_write");
    expect(legacy.inputSchema.required).toEqual(["kind", "body"]);
    expect(Object.keys(legacy.inputSchema.properties)).toEqual(["kind", "body", "key", "project", "area", "tags"]);
    expect((await s.rpc("ping")).result).toEqual({});
    expect((await s.rpc("bogus/method")).error.code).toBe(-32601);
    // the notification got no response; the bad line got a parse error with id null
    expect(s.all.filter((m) => m.id === undefined).length).toBe(0);
    expect(s.all.some((m) => m.id === null && m.error?.code === -32700)).toBe(true);
  });

  test("fallback core: write/search/get/close/brief via legacy + hifz names", async () => {
    const { home, proj } = tmpHome();
    const s = spawnServer({ HIFZ_HOME: home, MEM_CWD: join(proj, "api"), FAKE_PROJ: proj, HIFZ_AGENT: "codex" });
    expect(await s.tool("mem_write", { kind: "status", body: "auth flow half done" })).toEqual({ text: "m1 saved", isError: false });
    expect((await s.tool("hifz_write", { kind: "status", body: "auth flow done" })).text).toBe("m2 saved (superseded m1)");
    const hits = await s.tool("mem_search", { q: "auth" });
    expect(hits.text).toMatch(/^m2 demo\/api status:status-api \(\d{4}-\d\d-\d\d\) auth flow done$/);
    expect((await s.tool("hifz_search", { q: "zzz" })).text).toBe("no hits");
    expect((await s.tool("hifz_search", { q: "doc" })).text).toBe("c7 demo/README.md:3 § Intro — a «doc» snippet");
    const got = await s.tool("mem_get", { id: "m2" });
    expect(got.text.split("\n")[0]).toMatch(/^m2 \[active\] demo\/api status:status-api tags= updated=\S+ src=codex\/mcp$/);
    expect(got.text).toContain("chain: m1[superseded]");
    expect((await s.tool("mem_get", { id: "m99" })).text).toBe("not found");
    expect((await s.tool("hifz_get", { id: "c7", around: 1 })).text).toBe("demo/README.md:3\nchunk body 1");
    expect((await s.tool("mem_close", { id: "m2", status: "done" })).text).toBe("m2 -> done");
    expect((await s.tool("mem_brief", {})).text).toContain("HIFZ demo/api");
    expect((await s.tool("hifz_brief", { project: "other" })).text).toContain("HIFZ other");
    const sec = await s.tool("mem_write", { kind: "fact", body: "key sk-abcdefghijklmnopqrstuvwxyz" });
    expect(sec.isError).toBe(true);
    expect(sec.text).toContain("secret");
    const ask = await s.tool("hifz_ask", { q: "x" });
    expect(ask.isError).toBe(true);
    expect(ask.text).toContain("needs the hifz daemon");
    expect((await s.tool("nope_tool")).isError).toBe(true);
  });

  test("daemon mode: calls go through HifzClient; ask + agent tools", async () => {
    const { home, proj } = tmpHome();
    const core = fakeCore(home, proj);
    const adapter = fakeAdapter();
    const d = await startDaemon({ home, port: 0, core, adapters: [adapter], brains: fakeBrains(), scanProcesses: () => [], agentPollMs: 60_000 });
    cleanups.push(() => d.stop());
    const s = spawnServer({ HIFZ_HOME: home, HIFZ_CWD: proj, FAKE_PROJ: "/unused", HIFZ_AGENT: "codex" });
    expect((await s.tool("hifz_write", { kind: "decision", body: "use postgres for jobs", key: "jobs" })).text).toBe("m1 saved");
    expect(core.mems.get("m1")?.source).toEqual({ agent: "codex", via: "mcp" });
    expect(core.reindexed).toEqual([]);
    await s.tool("hifz_search", { q: "postgres" });
    expect(core.reindexed).toEqual([{ project: "demo" }]); // first search reindexes the current project
    const ask = await s.tool("hifz_ask", { q: "postgres" });
    expect(ask).toEqual({ text: "answer for postgres [m1]\ncited: m1", isError: false });

    const pend = await s.tool("agent_run", { agent: "claude", prompt: "fix it", mode: "auto" });
    expect(pend.text).toContain("pending_approval");
    expect(pend.text).toContain("awaiting approval");
    const id = pend.text.split(" ")[0];
    const c = new HifzClient(d.url, d.token);
    expect((await c.run(id)).req).toMatchObject({ requestedBy: "codex", cwd: proj, headless: true });

    const ran = await s.tool("agent_run", { agent: "claude", prompt: "hello", wait: 5 });
    expect(ran.text).toMatch(/^r\S+ claude exited mode=default headless depth=0 exit=0 by=codex — hello\noutput:\nran: hello parent=r\S+\n$/);
    const rid = ran.text.split(" ")[0];
    expect((await s.tool("agent_status", { id: rid })).text).toContain("ran: hello");
    const list = (await s.tool("agent_list")).text;
    expect(list).toContain("claude installed 1.0 mcp=y rules=y hooks=y live=0");
    expect(list).toContain(id);

    // child agent: HIFZ_RUN_PARENT sets parentRunId → depth 1
    const child = spawnServer({ HIFZ_HOME: home, HIFZ_CWD: proj, HIFZ_AGENT: "claude", HIFZ_RUN_PARENT: rid });
    const cr = await child.tool("agent_run", { agent: "claude", prompt: "sub" });
    expect(cr.text).toContain("depth=1");
    expect(cr.text).toContain("by=claude");
  });

  test("no daemon and no core: clear error", async () => {
    const { home } = tmpHome();
    const t = createTools({ home, cwd: home, env: {} });
    const r = await t.call("hifz_search", { q: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("hifz daemon not running");
    expect(TOOLS.length).toBe(9);
  });
});

describe("mcp resilience", () => {
  const boot = (home: string, proj: string, port = 0) =>
    startDaemon({ home, port, core: fakeCore(home, proj), adapters: [fakeAdapter()], brains: fakeBrains(), scanProcesses: () => [], agentPollMs: 60_000 });

  test("daemon restarted with a new token on the same port: reconnects instead of 'bad token'", async () => {
    const { home, proj } = tmpHome();
    const d1 = await boot(home, proj);
    const t = createTools({ home, cwd: proj, env: {} });
    expect((await t.call("hifz_write", { kind: "fact", body: "first" })).text).toBe("m1 saved");
    const port = +new URL(d1.url).port, token1 = d1.token;
    await d1.stop();
    const d2 = await boot(home, proj, port);
    cleanups.push(() => d2.stop());
    expect(d2.token).not.toBe(token1);
    const r = await t.call("hifz_write", { kind: "fact", body: "second" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe("m1 saved"); // fresh fake core behind the new daemon
    expect((await t.backend()).client?.token).toBe(d2.token);
  });

  test("started on the core fallback: hands back to the daemon once one answers", async () => {
    const { home, proj } = tmpHome();
    const fallback = fakeCore(home, proj);
    const t = createTools({ home, cwd: proj, env: {}, openCore: () => fallback, probeMs: 0 });
    await t.call("hifz_write", { kind: "fact", body: "offline" });
    expect((await t.backend()).kind).toBe("core");
    const d = await boot(home, proj);
    cleanups.push(() => d.stop());
    expect((await t.backend()).kind).toBe("daemon");
    expect((await t.call("hifz_write", { kind: "fact", body: "online" })).text).toBe("m1 saved");
  });

  test("no daemon: spawnDaemon is tried before the core fallback", async () => {
    const { home, proj } = tmpHome();
    let d: Awaited<ReturnType<typeof boot>> | null = null;
    const t = createTools({
      home, cwd: proj, env: {}, openCore: () => { throw new Error("should not fall back"); },
      spawnDaemon: async () => { d = await boot(home, proj); return HifzClient.connect(home); },
    });
    cleanups.push(() => d?.stop());
    expect((await t.call("hifz_write", { kind: "fact", body: "spawned" })).text).toBe("m1 saved");
    expect((await t.backend()).kind).toBe("daemon");
  });

  test("spawnDaemon that fails falls back to core", async () => {
    const { home, proj } = tmpHome();
    const t = createTools({ home, cwd: proj, env: {}, openCore: () => fakeCore(home, proj), spawnDaemon: async () => null });
    expect((await t.call("hifz_write", { kind: "fact", body: "x" })).text).toBe("m1 saved");
    expect((await t.backend()).kind).toBe("core");
  });
});
