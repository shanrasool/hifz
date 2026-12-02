// process matching + ps/lsof parsing + agentsInfo assembly
import { afterAll, expect, test } from "bun:test";
import { rmSync } from "fs";
import type { AgentId, ProcInfo } from "@hifz/core";
import { agentsInfo, createAdapters, descendants, matchAgent, parseLsof, parsePs, scanProcesses } from "../src/index.ts";
import { CWD, makeHome, noExec } from "./helpers.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const p = (args: string, pid = 1, ppid = 0): ProcInfo => ({ pid, ppid, cpu: 0, rss: 0, etime: "00:01", args });
const who = (args: string) => (["claude", "codex", "opencode", "gemini", "agy", "cursor"] as AgentId[]).filter((id) => matchAgent(id, p(args)));

test("agent process matching", () => {
  const cases: [string, AgentId[]][] = [
    ["claude", ["claude"]],
    ["/Users/u/.local/bin/claude --resume abc", ["claude"]],
    ["/Applications/Claude.app/Contents/MacOS/Claude", []],
    ["/bin/zsh -c source /Users/u/.claude-work/shell-snapshots/x.sh && claude --print hi", []],
    ["claude --version", []],
    ["/Users/u/.codex/packages/bin/codex app-server --listen unix:// --analytics-default-enabled", ["codex"]],
    ["/Users/u/.codex/packages/bin/codex app-server daemon pid-update-loop", []],
    ["codex exec --json -", ["codex"]],
    ["codex mcp-server", []],
    ["opencode -s ses_abc", ["opencode"]],
    ["opencode", ["opencode"]],
    ["opencode serve --port 4096", []],
    ["/Applications/Pen.app/Contents/Resources/mcp-server-darwin-arm64 --app desktop --agent openCodeCLI", []],
    ["node /opt/homebrew/bin/gemini", ["gemini"]],
    ["node /opt/homebrew/lib/node_modules/@google/gemini-cli/dist/index.js", ["gemini"]],
    ["/Users/u/.local/bin/agy --mode plan", ["agy"]],
    ["agy mcp list", []],
    ["/Users/u/Library/Application Support/Cursor/User/globalStorage/anysphere.cursor-agent-worker/agent-cli/.local/bin/cursor-agent --use-system-ca /x", ["cursor"]],
    ["/Applications/Cursor.app/Contents/MacOS/Cursor", ["cursor"]],
    ["Cursor Helper: mcp-process", []],
    ["/System/Library/PrivateFrameworks/TextInputUIMacHelper.framework/Versions/A/XPCServices/CursorUIViewService.xpc/Contents/MacOS/CursorUIViewService", []],
    ["/Users/u/.pencil/mcp/cursor/out/mcp-server-darwin-arm64 --app cursor --agent claudeCodeCLI", []],
    ["/opt/homebrew/bin/bun /Users/u/.mem/mem.ts mcp", []],
  ];
  for (const [args, want] of cases) expect([args, who(args)]).toEqual([args, want]);
});

test("ps / lsof parsing and descendants", () => {
  const procs = parsePs(" 100     1   0.7 454848    12:12:51 claude\n 101   100   0.0   4976    12:12:51 /x/mcp-server --a b\n 102   101   1.0   10 00:01 bun test\nbad line\n");
  expect(procs).toEqual([
    { pid: 100, ppid: 1, cpu: 0.7, rss: 454848, etime: "12:12:51", args: "claude" },
    { pid: 101, ppid: 100, cpu: 0, rss: 4976, etime: "12:12:51", args: "/x/mcp-server --a b" },
    { pid: 102, ppid: 101, cpu: 1, rss: 10, etime: "00:01", args: "bun test" },
  ]);
  expect(descendants(100, procs).map((x) => x.pid)).toEqual([101, 102]);
  expect([...parseLsof("p100\nfcwd\nn/work/demo\np101\nfcwd\nn/work/other dir\n")]).toEqual([[100, "/work/demo"], [101, "/work/other dir"]]);
});

test("scanProcesses fills cwd only for agents (one lsof call)", async () => {
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    return argv[0] === "ps" ? "10 1 0 1 00:01 claude\n11 1 0 1 00:01 vim\n12 1 0 1 00:01 opencode\n" : "p10\nn/work/demo\np12\nn/work/x\n";
  };
  const procs = await scanProcesses(undefined, { platform: "darwin", run });
  expect(procs.map((x) => x.cwd)).toEqual(["/work/demo", undefined, "/work/x"]);
  expect(calls[1]).toEqual(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", "10,12"]);
});

test("Windows command lines match agents", () => {
  expect(matchAgent("claude", { args: "C:\\Users\\a\\.local\\bin\\claude.exe --resume" })).toBe(true);
  expect(matchAgent("codex", { args: '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js' })).toBe(true);
  expect(matchAgent("gemini", { args: "C:\\Users\\a\\AppData\\Roaming\\npm\\gemini.cmd" })).toBe(true);
  expect(matchAgent("claude", { args: "C:\\Windows\\System32\\cmd.exe /c claude" })).toBe(false); // the shim's shell, not the agent
  expect(matchAgent("claude", { args: "C:\\x\\hifz.exe mcp" })).toBe(false);
});

test("real process list includes this process (every OS)", async () => {
  const procs = await scanProcesses(() => false);
  const me = procs.find((p) => p.pid === process.pid);
  expect(me).toBeDefined();
  expect(me!.ppid).toBe(process.ppid);
});

const home = makeHome();
afterAll(() => rmQuiet(home));
test("agentsInfo assembles AgentInfo with live sessions and children", async () => {
  const ads = createAdapters({ home, exec: noExec, path: "/nonexistent" });
  const procs: ProcInfo[] = [
    { pid: 4242, ppid: 1, cpu: 2, rss: 2048, etime: "05:00", args: "claude", cwd: CWD },
    { pid: 4243, ppid: 4242, cpu: 0, rss: 10, etime: "05:00", args: "/x/mcp-server-darwin-arm64 --app cursor", cwd: undefined },
    { pid: 50, ppid: 1, cpu: 0, rss: 10, etime: "1-00:00:00", args: "opencode", cwd: CWD },
    { pid: 51, ppid: 50, cpu: 0, rss: 10, etime: "1-00:00:00", args: "opencode", cwd: CWD }, // worker of 50: not listed separately
  ];
  const info = await agentsInfo(ads, procs, (cwd) => ({ project: cwd === CWD ? "demo" : "", area: "" }));
  expect(info.map((a) => a.id)).toEqual(["claude", "codex", "opencode", "gemini", "agy", "cursor"]);
  const c = info[0];
  expect(c).toMatchObject({ label: "Claude Code", installed: false, wiring: { mcp: false, rules: false, hooks: false } });
  expect(c.live).toHaveLength(1);
  expect(c.live[0]).toMatchObject({ agent: "claude", pid: 4242, cwd: CWD, scope: { project: "demo", area: "" }, sessionId: "11111111-1111-4111-8111-111111111111", model: "claude-test-1", memCalls: 2, cpu: 2, rss: 2048, startedAgo: "05:00" });
  expect(c.live[0].children.map((x) => x.pid)).toEqual([4243]);
  expect(info[2].live.map((l) => [l.pid, l.sessionId])).toEqual([[50, "ses_demo1"]]);
  expect(c.permissionModes.length).toBe(4);
});
