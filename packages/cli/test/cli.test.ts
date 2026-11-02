import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { HifzClient } from "@hifz/daemon";
import { main, parseArgs, UsageError, factories as realFactories, type Factories, type Io } from "../src/index.ts";
import { fakeAdapter, fakeBrains, fakeCore } from "../../daemon/test/fakes.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function env() {
  const home = mkdtempSync(join(tmpdir(), "hifz-cli-"));
  const proj = join(home, "proj");
  mkdirSync(join(proj, "api"), { recursive: true });
  cleanups.push(() => rmQuiet(home));
  const core = fakeCore(home, proj);
  const adapter = fakeAdapter();
  const brains = fakeBrains();
  const migrated: unknown[] = [], spawned: number[] = [];
  const f: Factories = {
    ...realFactories,
    openCore: () => core, adapters: () => [adapter], brains: () => brains, capture: () => undefined,
    scanProcesses: () => [], migrate: (o) => { migrated.push(o); return { imported: 3, dryRun: o.dryRun }; }, mcpCommand: () => ["hifz", "mcp"],
    spawnDaemon: async () => { spawned.push(1); return null; },
  };
  return { home, proj, core, adapter, brains, f, migrated, spawned };
}

async function run(argv: string[], e: ReturnType<typeof env>, o: { stdin?: string; cwd?: string; env?: Record<string, string>; until?: Promise<unknown>; tty?: string[] } = {}) {
  let out = "", err = "";
  const io: Io = {
    out: (s) => { out += s; }, err: (s) => { err += s; }, stdin: async () => o.stdin ?? "",
    env: { HIFZ_HOME: e.home, ...o.env }, cwd: o.cwd ?? e.proj, factories: e.f, until: o.until,
    ...(o.tty ? { isTTY: true, ask: async () => o.tty!.shift() ?? "" } : {}),
  };
  const code = await main(argv, io);
  return { code, out, err };
}

// run `hifz daemon start` in-process until the returned stop() is called
async function daemon(e: ReturnType<typeof env>) {
  let release!: () => void;
  const until = new Promise<void>((r) => (release = r));
  const done = run(["daemon", "start", "--port", "0"], e, { until });
  let c: HifzClient | null = null;
  for (let i = 0; i < 100 && !c; i++) { c = await HifzClient.connect(e.home); if (!c) await Bun.sleep(20); }
  if (!c) throw new Error("daemon did not start");
  const stop = async () => { release(); return done; };
  cleanups.push(async () => { release(); await done; });
  return { c, stop };
}

describe("args", () => {
  test("flags, values, booleans, negation, --", () => {
    const p = parseArgs(["a", "--kind", "todo", "--key=x y", "--full", "--no-docs", "b", "--", "--literal"], { str: ["kind", "key"], bool: ["full", "docs"] });
    expect(p._).toEqual(["a", "b", "--literal"]);
    expect(p.flags).toEqual({ kind: "todo", key: "x y", full: true, docs: false });
    expect(parseArgs(["-h"]).flags.help).toBe(true);
    expect(() => parseArgs(["--nope"])).toThrow(UsageError);
    expect(() => parseArgs(["--kind"], { str: ["kind"] })).toThrow("needs a value");
    expect(() => parseArgs(["--full=1"], { bool: ["full"] })).toThrow("takes no value");
  });
});

describe("cli", () => {
  test("daemon stop asks the daemon over the API (portable; no signals)", async () => {
    const e = env();
    let release!: () => void;
    const done = run(["daemon", "start", "--port", "0"], e, { until: new Promise<void>((r) => (release = r)) });
    cleanups.push(async () => { release(); await done; });
    let c: HifzClient | null = null;
    for (let i = 0; i < 100 && !c; i++) { c = await HifzClient.connect(e.home); if (!c) await Bun.sleep(20); }
    expect(c).not.toBeNull();
    const stop = await run(["daemon", "stop"], e);
    expect(stop.out).toContain("hifz daemon: stopped");
    expect((await done).out).toContain("hifz daemon: stopped"); // the start command returned on its own
    expect(await HifzClient.connect(e.home)).toBeNull();
  });

  test("help, per-command help, unknown command, usage errors", async () => {
    const e = env();
    const h = await run(["--help"], e);
    expect(h.code).toBe(0);
    for (const c of ["daemon start", "mcp", "search", "ask", "get", "write", "close", "list", "brief", "reindex", "migrate", "agents", "run", "inbox", "models", "init", "hook <claude"])
      expect(h.out).toContain("hifz " + c);
    expect((await run(["write", "--help"], e)).out).toContain("hifz write --kind");
    expect((await run(["help", "run"], e)).out).toContain("hifz run <agent>");
    expect((await run(["frobnicate"], e)).code).toBe(2);
    const u = await run(["write", "no kind"], e);
    expect(u.code).toBe(2);
    expect(u.err).toContain("usage: hifz write");
    expect((await run(["search", "--bogus"], e)).err).toContain("unknown flag --bogus");
    expect((await run(["search", "x", "--mode", "fuzzy"], e)).code).toBe(2);
  });

  test("memory commands fall back to core when no daemon", async () => {
    const e = env();
    const w = await run(["write", "--kind", "status", "--tags", "a,b", "auth", "is", "half", "done"], e, { cwd: join(e.proj, "api"), env: { HIFZ_AGENT: "codex" } });
    expect(w).toMatchObject({ code: 0, out: "m1 saved\n" });
    expect(e.core.mems.get("m1")).toMatchObject({ area: "api", tags: ["a", "b"], source: { agent: "codex", via: "cli" } });
    expect((await run(["search", "auth"], e)).out).toMatch(/^m1 demo\/api status:status-api \(\d{4}-\d\d-\d\d\) auth is half done\n$/);
    expect((await run(["get", "m1"], e)).out).toContain("m1 [active] demo/api");
    expect((await run(["get", "c7", "2"], e)).out).toBe("demo/README.md:3\nchunk body 2\n");
    expect((await run(["get", "m42"], e))).toMatchObject({ code: 1 });
    expect((await run(["list", "--project", "demo"], e)).out).toBe("m1 demo/api status:status-api auth is half done\n");
    expect((await run(["brief", "api"], e)).out).toBe("HIFZ demo/api — 1 memories\n");
    expect((await run(["reindex", "--full"], e)).out).toContain("seen 1");
    expect(e.core.reindexed).toEqual([{ full: true }]);
    expect((await run(["close", "m1", "done"], e)).out).toBe("m1 -> done\n");
    expect((await run(["list"], e)).out).toBe("no memories\n");
    const sec = await run(["write", "--kind", "fact", "sk-abcdefghijklmnopqrstuvwxyz"], e);
    expect(sec.code).toBe(1);
    expect(sec.err).toContain("secret");
  });

  test("ask falls back to an in-process brain", async () => {
    const e = env();
    e.core.write({ kind: "fact", body: "postgres jobs", project: "demo" });
    const r = await run(["ask", "postgres"], e);
    expect(r.out).toBe("answer for postgres [m1]\ncited: m1\n");
    expect(r.err).toContain("searching 'postgres'");
  });

  test("daemon start/status/stop-path + daemon-backed commands", async () => {
    const e = env();
    expect((await run(["daemon", "status"], e)).code).toBe(1);
    const { c, stop } = await daemon(e);
    const st = await run(["daemon", "status"], e);
    expect(st.code).toBe(0);
    expect(st.out).toContain("running http://127.0.0.1:");
    expect((await run(["daemon", "start", "--port", "0"], e)).code).toBe(1); // already running

    expect((await run(["write", "--kind", "decision", "--key", "jobs", "use postgres"], e)).out).toBe("m1 saved\n");
    expect(e.core.mems.get("m1")?.source.via).toBe("cli");
    expect((await run(["search", "postgres"], e)).out).toContain("m1 demo decision:jobs");
    expect((await run(["ask", "postgres"], e)).out).toBe("answer for postgres [m1]\ncited: m1\n");
    expect((await run(["agents"], e)).out).toContain("claude installed 1.0 mcp=y");

    const r = await run(["run", "claude", "say", "hi", "--headless"], e, { env: { HIFZ_AGENT: "codex" } });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^ran: say hi parent=r\S+\n$/);
    expect(r.err).toContain("exited");
    const pend = await run(["run", "claude", "danger", "--mode", "auto", "--headless"], e);
    expect(pend.err).toContain("pending_approval");
    expect(pend.err).toContain("awaiting approval");
    expect((await c.runs("pending_approval"))[0].req.requestedBy).toBe("cli");
    expect((await run(["run", "claude", "x", "--mode", "yolo"], e)).code).toBe(2);

    e.core.inbox.add([{ candidate: { kind: "todo", body: "write docs", key: "docs" }, rationale: "r", confidence: 0.8, evidence: "", session: { agent: "claude", id: "s", cwd: e.proj } }]);
    e.core.inbox.add([{ candidate: { kind: "fact", body: "noise" }, rationale: "r", confidence: 0.2, evidence: "", session: { agent: "claude", id: "s", cwd: e.proj } }]);
    const ib = await run(["inbox"], e);
    expect(ib.out).toBe("i1 0.80 todo:docs write docs — claude\ni2 0.20 fact noise — claude\n");
    expect((await run(["inbox", "accept", "i1"], e)).out).toBe("m2 saved\n");
    expect((await run(["inbox", "reject", "i2"], e)).out).toBe("i2 rejected\n");
    expect((await run(["inbox"], e)).out).toBe("inbox empty\n");

    const m = await run(["models"], e);
    expect(m.out).toContain("search: fake/m1");
    expect(m.out).toContain("fake (openai-compatible) available — m1");
    expect((await run(["models", "set", "capture", "fake", "m9"], e)).out).toBe("capture: fake/m9\n");
    expect(e.brains.choices.capture).toEqual({ provider: "fake", model: "m9" });
    expect((await run(["models", "set", "nope", "fake", "m9"], e)).code).toBe(2);

    expect((await run(["migrate", "--from", e.home + "/state.db"], e)).err).toContain("stop the daemon first");
    const end = await stop();
    expect(end.code).toBe(0);
    expect(existsSync(join(e.home, "daemon.json"))).toBe(false);
  });

  test("run needs the daemon", async () => {
    const e = env();
    const r = await run(["run", "claude", "hi"], e);
    expect(r.code).toBe(1);
    expect(r.err).toContain("needs the hifz daemon");
  });

  test("init is a dry run unless --apply/--yes; interactive on a terminal", async () => {
    const e = env();
    let dry: boolean | undefined;
    e.adapter.install = async (o) => { dry = o.dryRun; return [{ file: "/fake/.claude.json", action: "modify", summary: `mcp ${o.mcpCommand.join(" ")}` }]; };
    const r = await run(["init"], e);
    expect(dry).toBe(true);
    expect(r.out).toBe("found: claude 1.0\nclaude:\n  modify /fake/.claude.json — mcp hifz mcp\ndry run: nothing written. Re-run with --yes (or in a terminal) to write these changes.\n");
    const y = await run(["init", "--yes"], e);
    expect(dry).toBe(false);
    expect(y.out).toContain("done. Restart your agents");
    expect(y.out).toContain("LLM: hifz_ask →");
    expect((await run(["init", "--apply"], e)).out).toContain("done.");

    dry = undefined;
    expect((await run(["init"], e, { tty: ["n"] })).out).toContain("nothing changed.");
    expect(dry).toBeUndefined();
    expect((await run(["init"], e, { tty: [""] })).out).toContain("done.");
    expect(dry as boolean | undefined).toBe(false);
    expect((await run(["init", "--agents", "codex"], e)).out).toContain("no supported agents found");

    expect((await run(["init", "--print", "mcp"], e)).out).toContain('"hifz": {\n      "command": "hifz",\n      "args": [\n        "mcp"');
    expect((await run(["init", "--print", "rules"], e)).out).toContain("hifz_brief");
    expect((await run(["init", "--print", "nope"], e)).code).toBe(2);
    expect((await run(["setup", "--dry-run"], e)).out).toContain("dry run");
  });

  test("migrate goes through the injected factory", async () => {
    const e = env();
    const db = join(e.home, "mem.db");
    writeFileSync(db, "");
    const r = await run(["migrate", "--from", db, "--dry-run"], e);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ imported: 3, dryRun: true });
    expect((e.migrated[0] as any).from).toBe(db);
    expect((await run(["migrate", "--from", "/nope.db"], e)).code).toBe(1);
  });

  test("unwired factories give a clear error", async () => {
    const e = env();
    e.f.openCore = realFactories.openCore;
    const r = await run(["list"], e);
    expect(r.code).toBe(1);
    expect(r.err).toContain("openCore is not wired");
  });

  test("session-start hooks speak each agent's format", async () => {
    const e = env();
    const stdin = JSON.stringify({ cwd: join(e.proj, "api") });
    expect((await run(["hook", "codex-start"], e, { stdin })).out).toBe(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "HIFZ demo/api — 0 memories" } }) + "\n");
    expect(JSON.parse((await run(["hook", "gemini-start"], e, { stdin })).out).hookSpecificOutput.additionalContext).toBe("HIFZ demo/api — 0 memories");
    expect(JSON.parse((await run(["hook", "cursor-start"], e, { stdin: JSON.stringify({ workspace_roots: [join(e.proj, "api")] }) })).out))
      .toEqual({ additional_context: "HIFZ demo/api — 0 memories" });
    expect((await run(["hook", "opencode-start", "--cwd", join(e.proj, "api")], e)).out).toBe("HIFZ demo/api — 0 memories\n");
    // outside any project: nothing (cursor still gets valid JSON)
    expect((await run(["hook", "codex-start"], e, { stdin: JSON.stringify({ cwd: e.home }) })).out).toBe("");
    expect((await run(["hook", "cursor-start"], e, { stdin: JSON.stringify({ cwd: e.home }) })).out).toBe("{}\n");
    expect((await run(["hook", "nope-start"], e)).code).toBe(2);
  });

  test("hook claude-start: reindex + brief, silent outside projects", async () => {
    const e = env();
    const r = await run(["hook", "claude-start"], e, { stdin: JSON.stringify({ cwd: join(e.proj, "api") }) });
    expect(r.out).toBe("HIFZ demo/api — 0 memories\n");
    expect(e.core.reindexed).toEqual([{ project: "demo" }]);
    expect((await run(["hook", "claude-start"], e, { stdin: JSON.stringify({ cwd: "/elsewhere" }) })).out).toBe("");
    expect((await run(["hook", "claude-start"], e, { stdin: "garbage", cwd: "/elsewhere" })).out).toBe("");
  });

  test("hook claude-stop: capture + nudge once per edit burst", async () => {
    const e = env();
    const jobs: any[] = [];
    e.f.capture = () => async (j) => { jobs.push(j); };
    const { stop } = await daemon(e);
    const tp = join(e.home, "t.jsonl");
    const edit = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: {} }] } });
    const memw = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__hifz__hifz_write", input: {} }] } });
    writeFileSync(tp, [memw, edit].join("\n") + "\n");
    const inp = { session_id: "abc", transcript_path: tp, cwd: e.proj };
    const r1 = await run(["hook", "claude-stop"], e, { stdin: JSON.stringify(inp) });
    expect(JSON.parse(r1.out)).toMatchObject({ decision: "block" });
    expect((await run(["hook", "claude-stop"], e, { stdin: JSON.stringify(inp) })).out).toBe(""); // already nudged
    expect((await run(["hook", "claude-stop"], e, { stdin: JSON.stringify({ ...inp, stop_hook_active: true }) })).out).toBe("");
    writeFileSync(tp, [memw, edit, "{}", edit, memw].join("\n") + "\n"); // wrote memory after the edit
    expect((await run(["hook", "claude-stop"], e, { stdin: JSON.stringify(inp) })).out).toBe("");
    expect((await run(["hook", "claude-stop"], e, { stdin: JSON.stringify({ ...inp, cwd: "/elsewhere" }) })).out).toBe("");
    await Bun.sleep(50);
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs[0]).toMatchObject({ agent: "claude", sessionId: "abc", transcriptPath: tp, cwd: e.proj });
    await stop();
  });
});
