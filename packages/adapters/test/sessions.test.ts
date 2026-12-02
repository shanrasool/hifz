// detect / sessions / transcript / liveInfo per adapter against fixture stores.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { AgentAdapter, ProcInfo, SessionEvent } from "@hifz/core";
import { createAdapters } from "../src/index.ts";
import { CWD, makeHome } from "./helpers.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

let home: string, ads: Record<string, AgentAdapter>;
const proc = (args: string, pid = 4242): ProcInfo => ({ pid, ppid: 1, cpu: 0, rss: 1000, etime: "01:00", args, cwd: CWD });
const types = (evs: SessionEvent[]) => evs.map((e) => e.type);

beforeAll(() => {
  home = makeHome();
  ads = Object.fromEntries(createAdapters({ home, exec: (bin) => (/claude(\.cmd)?$/.test(bin) ? "2.1.310 (Claude Code)\n" : ""), path: join(home, "bin"),
    scopeOf: (cwd) => ({ project: cwd.split("/").pop() ?? "", area: "" }) }).map((a) => [a.id, a]));
});
afterAll(() => rmQuiet(home));

test("detect finds binaries on the given PATH and parses --version", async () => {
  mkdirSync(join(home, "bin"));
  const bin = join(home, process.platform === "win32" ? "bin/claude.cmd" : "bin/claude"); // npm's Windows shim
  writeFileSync(bin, "#!/bin/sh\n");
  chmodSync(bin, 0o755);
  const d = await ads.claude.detect();
  expect(d).toMatchObject({ installed: true, bin, version: "2.1.310" });
  expect(d.configPaths).toContain(join(home, ".claude.json"));
  expect((await ads.codex.detect()).installed).toBe(false);
});

describe("claude", () => {
  test("sessions + summary counters", async () => {
    const [s] = await ads.claude.sessions({});
    expect(s).toMatchObject({
      agent: "claude", id: "11111111-1111-4111-8111-111111111111", cwd: CWD, scope: { project: "demo", area: "" },
      title: "Blue widget rationale", model: "claude-test-1", turns: 1, toolCalls: 3, memReads: 1, memWrites: ["m7k2qd9x"],
      started: "2026-10-20T10:00:01.000Z", ended: "2026-10-20T10:00:08.000Z",
    });
    expect(await ads.claude.sessions({ cwd: "/elsewhere" })).toEqual([]);
    expect(await ads.claude.sessions({ since: "2030-01-01T00:00:00Z" })).toEqual([]);
  });
  test("transcript events + incremental reads", async () => {
    const [s] = await ads.claude.sessions({});
    const r = await ads.claude.transcript(s);
    expect(types(r.events)).toEqual(["user", "tool", "tool_result", "tool", "tool_result", "tool", "tool_result", "assistant"]);
    expect(r.events[1]).toMatchObject({ type: "tool", name: "mcp__hifz__hifz_search", input: "blue widget", isMem: true });
    expect(r.events[2]).toMatchObject({ type: "tool_result", name: "mcp__hifz__hifz_search", text: "m12 decision blue widget is cheaper" });
    expect(r.events[3]).toMatchObject({ name: "Bash", input: "ls /work/demo", isMem: false });
    expect(r.events[7]).toMatchObject({ type: "assistant", text: "Because it is cheaper (m12).", model: "claude-test-1" });
    expect((await ads.claude.transcript(s, { fromByte: r.nextByte })).events).toEqual([]);
    appendFileSync(s.transcriptPath!, JSON.stringify({ type: "user", cwd: CWD, message: { role: "user", content: "next question" }, timestamp: "2026-10-20T10:01:00.000Z" }) + "\n" + '{"type":"assistant","partial');
    const r2 = await ads.claude.transcript(s, { fromByte: r.nextByte });
    expect(r2.events).toEqual([{ t: "2026-10-20T10:01:00.000Z", type: "user", text: "next question" }]);
    expect(r2.nextByte).toBeGreaterThan(r.nextByte);
  });
  test("liveInfo via sessions/<pid>.json", async () => {
    const li = await ads.claude.liveInfo(proc("claude"), CWD);
    expect(li).toMatchObject({ sessionId: "11111111-1111-4111-8111-111111111111", model: "claude-test-1", lastPrompt: "next question", memCalls: 2 });
    expect(li.lastTool).toBe("mcp__hifz__hifz_write: Blue widget chosen: cheaper.");
    expect(li.lastToolAt).toBe("2026-10-20T10:00:06.000Z");
    expect(li.title).toBe("Blue widget rationale");
    expect(li.transcriptPath).toEndWith("11111111-1111-4111-8111-111111111111.jsonl");
  });
  test("liveInfo never pairs a session id with another session's transcript", async () => {
    // pid file names a session that has no transcript yet: fall back to the newest file AND its id (resume would fail otherwise)
    writeFileSync(join(home, ".claude/sessions/5151.json"), JSON.stringify({ pid: 5151, sessionId: "99999999-9999-4999-8999-999999999999", cwd: CWD }));
    const li = await ads.claude.liveInfo(proc("claude", 5151), CWD);
    expect(li.sessionId).toBe("11111111-1111-4111-8111-111111111111");
    expect(li.transcriptPath).toEndWith(`${li.sessionId}.jsonl`);
  });
});

describe("codex", () => {
  test("sessions + transcript", async () => {
    const [s] = await ads.codex.sessions({ cwd: CWD });
    expect(s).toMatchObject({ agent: "codex", id: "0190aaaa-bbbb-7ccc-8ddd-eeeeffff0001", cwd: CWD, title: "Readme section", model: "test-model", turns: 1, toolCalls: 2, memReads: 1 });
    const r = await ads.codex.transcript(s);
    expect(types(r.events)).toEqual(["user", "tool", "tool_result", "tool", "tool_result", "assistant"]);
    expect(r.events[0]).toMatchObject({ text: "add a readme section" });
    expect(r.events[1]).toMatchObject({ name: "mcp__hifz__hifz_search", input: "readme style", isMem: true });
    expect(r.events[2]).toMatchObject({ name: "mcp__hifz__hifz_search", text: "no hits" });
    expect(r.events[5]).toMatchObject({ type: "assistant", text: "Added the section.", model: "test-model" });
  });
  test("liveInfo picks the newest rollout for the cwd", async () => {
    const { utimesSync } = await import("fs");
    const f = join(home, ".codex/sessions/2026/10/20/rollout-2026-10-20T10-00-00-0190aaaa-bbbb-7ccc-8ddd-eeeeffff0001.jsonl");
    utimesSync(f, new Date(), new Date());
    expect(await ads.codex.liveInfo(proc("codex"), CWD)).toMatchObject({ sessionId: "0190aaaa-bbbb-7ccc-8ddd-eeeeffff0001", model: "test-model", lastPrompt: "add a readme section", lastTool: "apply_patch: *** Begin Patch\n*** End Patch", memCalls: 1 });
    expect(await ads.codex.liveInfo(proc("codex"), "/nowhere")).toEqual({});
  });
});

describe("opencode", () => {
  test("sessions from SQLite (top-level only)", async () => {
    const list = await ads.opencode.sessions({});
    expect(list.map((s) => s.id)).toEqual(["ses_demo1", "ses_other"]);
    expect(list[0]).toMatchObject({ cwd: CWD, title: "Refactor the parser", model: "test/model-1", turns: 1, toolCalls: 3, memReads: 1, memWrites: ["m8ab"], started: "2026-10-20T10:00:00Z", ended: "2026-10-20T10:01:00Z" });
    expect((await ads.opencode.sessions({ cwd: "/work/other" })).map((s) => s.id)).toEqual(["ses_other"]);
  });
  test("transcript with row cursor", async () => {
    const [s] = await ads.opencode.sessions({ cwd: CWD });
    const r = await ads.opencode.transcript(s);
    expect(types(r.events)).toEqual(["user", "tool", "tool_result", "tool", "tool_result", "tool", "tool_result", "assistant"]);
    expect(r.events[0]).toMatchObject({ text: "refactor the parser please" });
    expect(r.events[1]).toMatchObject({ name: "hifz_hifz_search", input: "parser", isMem: true });
    expect(r.events[6]).toMatchObject({ name: "bash", text: "1 failing", isError: true });
    expect(r.events[7]).toMatchObject({ type: "assistant", model: "test/model-1" });
    expect(r.nextByte).toBe(9);
    expect((await ads.opencode.transcript(s, { fromByte: r.nextByte })).events).toEqual([]);
  });
  test("liveInfo by cwd and by -s <id>", async () => {
    expect(await ads.opencode.liveInfo(proc("opencode"), CWD)).toMatchObject({ sessionId: "ses_demo1", model: "test/model-1", lastPrompt: "refactor the parser please", lastTool: "bash: bun test", memCalls: 2 });
    expect((await ads.opencode.liveInfo(proc("opencode -s ses_other"), CWD)).sessionId).toBe("ses_other");
  });
});

describe("gemini", () => {
  test("sessions resolve the sha256 project hash back to a cwd", async () => {
    const g = createAdapters({ home, knownDirs: () => [CWD] }).find((a) => a.id === "gemini")!;
    const [s] = await g.sessions({});
    expect(s).toMatchObject({ id: "abcd1234-0000-4000-8000-000000000002", cwd: CWD, model: "gemini-test", turns: 1, toolCalls: 2, memReads: 0, memWrites: ["m9zz"], title: "summarize the readme" });
    expect((await ads.gemini.sessions({ cwd: CWD }))[0].cwd).toBe(CWD);
    expect(await ads.gemini.sessions({ cwd: "/nowhere" })).toEqual([]);
  });
  test("transcript with message-index cursor", async () => {
    const [s] = await ads.gemini.sessions({ cwd: CWD });
    const r = await ads.gemini.transcript(s);
    expect(types(r.events)).toEqual(["user", "tool", "tool_result", "tool", "tool_result", "assistant"]);
    expect(r.events[1]).toMatchObject({ name: "read_file", input: "/work/demo/README.md" });
    expect(r.events[2]).toMatchObject({ text: "# Demo" });
    expect(r.events[3]).toMatchObject({ name: "hifz_write", isMem: true });
    expect(r.nextByte).toBe(4);
    expect((await ads.gemini.transcript(s, { fromByte: 3 })).events.map((e) => e.type)).toEqual(["assistant"]);
  });
  test("liveInfo", async () => {
    expect(await ads.gemini.liveInfo(proc("node /usr/local/bin/gemini"), CWD)).toMatchObject({ sessionId: "abcd1234-0000-4000-8000-000000000002", lastPrompt: "summarize the readme", lastTool: "hifz_write: Demo readme is one line.", memCalls: 1 });
  });
});

describe("agy", () => {
  test("sessions from conversation_summaries.db, steps decoded from protobuf", async () => {
    const list = await ads.agy.sessions({});
    expect(list.map((s) => s.id)).toEqual(["aaaaaaaa-0000-4000-8000-000000000003"]); // child conversation excluded
    expect(list[0]).toMatchObject({ cwd: CWD, title: "Fix flaky test", turns: 1, toolCalls: 2, memReads: 1, started: "2026-10-20T10:00:00Z", ended: "2026-10-20T10:00:03Z" });
    expect(await ads.agy.sessions({ cwd: "/nowhere" })).toEqual([]);
  });
  test("transcript with step cursor", async () => {
    const [s] = await ads.agy.sessions({ cwd: CWD });
    const r = await ads.agy.transcript(s);
    expect(r.events).toEqual([
      { t: "2026-10-20T10:00:00Z", type: "user", text: "fix the flaky test" },
      { t: "2026-10-20T10:00:01Z", type: "tool", name: "hifz_search", input: "flaky test", isMem: true },
      { t: "2026-10-20T10:00:01Z", type: "tool", name: "run_command", input: "bun test", isMem: false },
      { t: "2026-10-20T10:00:02Z", type: "tool_result", name: "run_command", text: "Command exited with code 0." },
      { t: "2026-10-20T10:00:03Z", type: "assistant", text: "The test is stable now." },
    ]);
    expect(r.nextByte).toBe(4);
    expect((await ads.agy.transcript(s, { fromByte: 3 })).events.map((e) => e.type)).toEqual(["assistant"]);
  });
  test("liveInfo by workspace uri", async () => {
    expect(await ads.agy.liveInfo(proc("agy"), CWD)).toMatchObject({ sessionId: "aaaaaaaa-0000-4000-8000-000000000003", lastPrompt: "fix the flaky test", lastTool: "run_command: bun test", memCalls: 1 });
  });
});

describe("cursor", () => {
  test("sessions + transcript (no timestamps or tool calls in the store)", async () => {
    const [s] = await ads.cursor.sessions({ cwd: CWD });
    expect(s).toMatchObject({ agent: "cursor", id: "c0ffee00-0000-4000-8000-000000000001", cwd: CWD, title: "plan the readme tasks", turns: 1, toolCalls: 0 });
    const r = await ads.cursor.transcript(s);
    expect(types(r.events)).toEqual(["user", "assistant", "assistant"]);
    expect(r.events[0]).toMatchObject({ text: "plan the readme tasks" });
    expect(r.nextByte).toBeGreaterThan(0);
  });
  test("liveInfo from --workspace", async () => {
    expect((await ads.cursor.liveInfo(proc("cursor-agent --workspace /work/demo"), "/")).sessionId).toBe("c0ffee00-0000-4000-8000-000000000001");
  });
});
