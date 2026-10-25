import { expect, test } from "bun:test";
import { ClaudeBrain, CLAUDE_READ_TOOLS, claudeAskArgs, claudeStreamParser, mcpConfigJson } from "../src/claude.ts";
import type { ProcHandle, SpawnFn } from "../src/proc.ts";
import { collect, fakeCore } from "./fakes.ts";

const L = (o: unknown) => JSON.stringify(o);
const FIXTURE = [
  L({ type: "system", subtype: "init", session_id: "s1", model: "claude-sonnet-5-5", tools: CLAUDE_READ_TOOLS, mcp_servers: [{ name: "hifz", status: "connected" }] }),
  L({ type: "stream_event", event: { type: "message_start", message: { id: "msg1" } } }),
  L({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me look." } } }),
  L({ type: "assistant", message: { id: "msg1", content: [{ type: "text", text: "Let me look." }] } }),
  L({ type: "assistant", message: { id: "msg1", content: [{ type: "tool_use", id: "tu1", name: "mcp__hifz__hifz_search", input: { q: "phoenix perps" } }] } }),
  L({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: [{ type: "text", text: "[m12] decision ..." }] }] } }),
  L({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{" } } }),
  L({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " Perps go via Phoenix [m12]" } } }),
  L({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " and docs [c34]." } } }),
  L({ type: "assistant", message: { id: "msg2", content: [{ type: "text", text: " Perps go via Phoenix [m12] and docs [c34]." }] } }),
  L({ type: "result", subtype: "success", is_error: false, duration_ms: 4321, result: "Let me look. Perps go via Phoenix [m12] and docs [c34]." }),
];

test("stream-json parser maps init, deltas, tool use and result", () => {
  const p = claudeStreamParser();
  const evs = FIXTURE.flatMap((l) => p.line(l));
  expect(evs).toEqual([
    { type: "status", text: "claude claude-sonnet-5-5 ready" },
    { type: "delta", text: "Let me look." },
    { type: "tool", name: "hifz_search", input: '{"q":"phoenix perps"}' },
    { type: "status", text: "searching 'phoenix perps'" },
    { type: "delta", text: " Perps go via Phoenix [m12]" },
    { type: "delta", text: " and docs [c34]." },
    { type: "citations", ids: ["m12", "c34"] },
    { type: "done", text: "Let me look. Perps go via Phoenix [m12] and docs [c34].", ms: 4321 },
  ]);
  expect(p.finished).toBe(true);
  expect(p.end(0, "")).toEqual([]);
});

test("parser without partial messages emits text from assistant events; ignores junk", () => {
  const p = claudeStreamParser();
  const evs = ["not json", "", L({ type: "assistant", message: { content: [{ type: "text", text: "not in memory" }] } }), L({ type: "rate_limit_event" })].flatMap((l) => p.line(l));
  expect(evs).toEqual([{ type: "delta", text: "not in memory" }]);
  expect(p.end(0, "")).toEqual([{ type: "citations", ids: [] }, { type: "done", text: "not in memory", ms: expect.any(Number) }]);
});

test("parser reports MCP failure, tool errors, error results and crashes", () => {
  const p = claudeStreamParser();
  expect(p.line(L({ type: "system", subtype: "init", mcp_servers: [{ name: "hifz", status: "failed" }] }))).toEqual([{ type: "status", text: "hifz MCP failed" }]);
  expect(p.line(L({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "permission denied" }] } }))).toEqual([{ type: "status", text: "tool error: permission denied" }]);
  expect(p.line(L({ type: "result", subtype: "error_max_turns", is_error: true }))).toEqual([{ type: "error", error: "error_max_turns" }]);
  expect(claudeStreamParser().end(1, "Not logged in")).toEqual([{ type: "error", error: "claude exited 1: Not logged in" }]);
});

test("ask args: inline MCP, read-only tools, no built-ins, no hooks", () => {
  const a = claudeAskArgs("claude-haiku-5-5", ["hifz", "mcp"], "SYS");
  const v = (f: string) => a[a.indexOf(f) + 1];
  expect(a.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
  expect(v("--model")).toBe("claude-haiku-5-5");
  expect(JSON.parse(v("--mcp-config"))).toEqual({ mcpServers: { hifz: { type: "stdio", command: "hifz", args: ["mcp"] } } });
  expect(v("--allowedTools")).toBe("mcp__hifz__hifz_search,mcp__hifz__hifz_get,mcp__hifz__hifz_brief");
  expect(v("--tools")).toBe("");
  expect(v("--permission-mode")).toBe("dontAsk");
  expect(v("--system-prompt")).toBe("SYS");
  expect(a).toContain("--strict-mcp-config");
  expect(JSON.parse(v("--settings"))).toEqual({ disableAllHooks: true });
  expect(claudeAskArgs("default", ["x"], "S")).not.toContain("--model");
  expect(mcpConfigJson(["bun", "/a/b.ts", "mcp"])).toBe('{"mcpServers":{"hifz":{"type":"stdio","command":"bun","args":["/a/b.ts","mcp"]}}}');
});

function fakeSpawn(lines: string[], code = 0, stderr = ""): SpawnFn & { calls: { cmd: string[]; stdin?: string; env?: any }[] } {
  const calls: { cmd: string[]; stdin?: string; env?: any }[] = [];
  const fn = ((cmd: string[], opts: { stdin?: string; env?: any }) => {
    calls.push({ cmd, stdin: opts.stdin, env: opts.env });
    const h: ProcHandle = { lines: (async function* () { yield* lines; })(), stderr: Promise.resolve(stderr), exited: Promise.resolve(code), kill() {} };
    return h;
  }) as SpawnFn & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

test("ClaudeBrain.ask streams events from the process and passes the question on stdin", async () => {
  const spawn = fakeSpawn(FIXTURE);
  const b = new ClaudeBrain({ id: "claude", kind: "claude" }, spawn);
  const evs = await collect(b.ask({ q: "how do perps work?", model: "claude-sonnet-5-5", project: "ghost-ai" }, { core: fakeCore([]), mcpCommand: ["hifz", "mcp"] }));
  expect(evs.at(-1)).toMatchObject({ type: "done" });
  expect(spawn.calls[0].stdin).toBe("how do perps work?");
  expect(spawn.calls[0].cmd[0]).toBe("claude");
  expect(spawn.calls[0].env.HIFZ_BRAIN).toBe("1");
  expect(spawn.calls[0].cmd.join(" ")).toContain('Current project: ghost-ai');
});

test("ClaudeBrain.complete parses --output-format json", async () => {
  const spawn = fakeSpawn([L({ type: "result", subtype: "success", is_error: false, result: '{"candidates":[]}' })]);
  const b = new ClaudeBrain({ id: "claude", kind: "claude", bin: "/x/claude" }, spawn);
  expect(await b.complete({ model: "default", json: true, messages: [{ role: "system", content: "S" }, { role: "user", content: "U" }] })).toBe('{"candidates":[]}');
  const cmd = spawn.calls[0].cmd;
  expect(cmd[0]).toBe("/x/claude");
  expect(cmd[cmd.indexOf("--output-format") + 1]).toBe("json");
  expect(cmd[cmd.indexOf("--system-prompt") + 1]).toContain("JSON");
  expect(spawn.calls[0].stdin).toBe("U");
  await expect(new ClaudeBrain({ id: "claude", kind: "claude" }, fakeSpawn([L({ type: "result", is_error: true, result: "Credit balance too low" })], 1)).complete({ model: "default", messages: [{ role: "user", content: "x" }] })).rejects.toThrow("Credit balance");
});

test("info lists the fixed model set", async () => {
  const i = await new ClaudeBrain({ id: "claude", kind: "claude", bin: "/definitely/missing/claude" }).info();
  expect(i.available).toBe(false);
  expect(i.models.map((m) => m.id)).toEqual(["default", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1"]);
});
