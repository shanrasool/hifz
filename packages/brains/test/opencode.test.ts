import { expect, test } from "bun:test";
import { OpencodeBrain, SESSION_RULES, fatalRetry, opencodeConfig, opencodeEventMapper, providerModels, splitModel } from "../src/opencode.ts";
import type { ProcHandle, SpawnFn } from "../src/proc.ts";
import { collect, fakeCore } from "./fakes.ts";

const S = "ses_1";
const EVENTS = [
  { type: "server.connected", properties: {} },
  { type: "session.status", properties: { sessionID: S, status: { type: "busy" } } },
  { type: "message.updated", properties: { sessionID: S, info: { id: "u1", sessionID: S, role: "user" } } },
  { type: "message.part.updated", properties: { sessionID: S, part: { id: "p0", sessionID: S, messageID: "u1", type: "text", text: "how do perps work?" } } },
  { type: "message.updated", properties: { sessionID: S, info: { id: "a1", sessionID: S, role: "assistant" } } },
  { type: "message.part.updated", properties: { sessionID: S, part: { id: "r1", sessionID: S, messageID: "a1", type: "reasoning", text: "" } } },
  { type: "message.part.delta", properties: { sessionID: S, messageID: "a1", partID: "r1", field: "text", delta: "thinking hard" } },
  { type: "message.part.updated", properties: { sessionID: S, part: { id: "t1", sessionID: S, messageID: "a1", type: "tool", callID: "c1", tool: "hifz_hifz_search", state: { status: "pending", input: {}, raw: "" } } } },
  { type: "message.part.updated", properties: { sessionID: S, part: { id: "t1", sessionID: S, messageID: "a1", type: "tool", callID: "c1", tool: "hifz_hifz_search", state: { status: "running", input: { q: "phoenix perps" }, time: { start: 1 } } } } },
  { type: "message.part.updated", properties: { sessionID: S, part: { id: "t1", sessionID: S, messageID: "a1", type: "tool", callID: "c1", tool: "hifz_hifz_search", state: { status: "completed", input: { q: "phoenix perps" }, output: "[m12] ..." } } } },
  { type: "message.part.updated", properties: { sessionID: "other", part: { id: "x", sessionID: "other", messageID: "zz", type: "text", text: "noise" } } },
  { type: "message.part.updated", properties: { sessionID: S, part: { id: "x1", sessionID: S, messageID: "a1", type: "text", text: "" } } },
  { type: "message.part.delta", properties: { sessionID: S, messageID: "a1", partID: "x1", field: "text", delta: "Perps go via Phoenix " } },
  { type: "message.part.delta", properties: { sessionID: S, messageID: "a1", partID: "x1", field: "text", delta: "[m12]." } },
  { type: "message.part.updated", properties: { sessionID: S, part: { id: "x1", sessionID: S, messageID: "a1", type: "text", text: "Perps go via Phoenix [m12]. See [c34]." } } },
  { type: "session.status", properties: { sessionID: S, status: { type: "idle" } } },
  { type: "session.idle", properties: { sessionID: S } },
];

test("event mapper: skips user text, reasoning, other sessions; dedupes tools; finishes on idle", () => {
  const m = opencodeEventMapper(S);
  const evs = EVENTS.flatMap((e) => m.map(e));
  expect(evs).toEqual([
    { type: "tool", name: "search", input: '{"q":"phoenix perps"}' },
    { type: "status", text: "searching 'phoenix perps'" },
    { type: "delta", text: "Perps go via Phoenix " },
    { type: "delta", text: "[m12]." },
    { type: "delta", text: " See [c34]." },
    { type: "citations", ids: ["m12", "c34"] },
    { type: "done", text: "Perps go via Phoenix [m12]. See [c34].", ms: expect.any(Number) },
  ]);
  expect(m.done).toBe(true);
});

test("event mapper: errors, permission asks and early idle", () => {
  const m = opencodeEventMapper(S);
  expect(m.map({ type: "session.idle", properties: { sessionID: S } })).toEqual([]); // idle before the prompt started
  expect(m.map({ type: "session.status", properties: { sessionID: S, status: { type: "retry", attempt: 1, message: "rate limited", next: 2 } } })).toEqual([{ type: "status", text: "retrying: rate limited" }]);
  expect(m.map({ type: "permission.asked", properties: { id: "p", sessionID: S, permission: "bash", patterns: [], metadata: {}, always: [] } })[0]).toMatchObject({ type: "error" });
  expect(m.done).toBe(true);
  const m2 = opencodeEventMapper(S);
  expect(m2.map({ type: "session.error", properties: { sessionID: S, error: { name: "ProviderAuthError", data: { message: "no key" } } } })).toEqual([{ type: "error", error: "no key" }]);
  const m3 = opencodeEventMapper(S);
  expect(m3.map({ type: "message.updated", properties: { sessionID: S, info: { id: "a", sessionID: S, role: "assistant", error: { name: "APIError", data: { message: "boom" } } } } })).toEqual([{ type: "error", error: "boom" }]);
});

const QUOTA = { type: "session.status", properties: { sessionID: S, status: { type: "retry", attempt: 1, message: "Free usage exceeded, subscribe to Go", next: 2,
  action: { reason: "free_tier_limit", provider: "opencode", title: "Free limit reached" } } } };

test("retry with an action (free tier quota) is fatal, plain retries are not", () => {
  expect(fatalRetry(QUOTA, S)).toBe("Free limit reached: Free usage exceeded, subscribe to Go");
  expect(fatalRetry(QUOTA, "ses_other")).toBeNull();
  expect(fatalRetry({ type: "session.status", properties: { sessionID: S, status: { type: "retry", attempt: 1, message: "rate limited" } } }, S)).toBeNull();
  const m = opencodeEventMapper(S);
  expect(m.map(QUOTA)).toEqual([{ type: "error", error: "Free limit reached: Free usage exceeded, subscribe to Go" }]);
  expect(m.done).toBe(true);
});

test("complete() aborts and throws instead of hanging on a quota retry", async () => {
  let aborted = false, release!: () => void;
  const stuck = new Promise<void>((r) => (release = r));
  const client = () => ({
    event: { subscribe: async () => ({ stream: (async function* () { await Bun.sleep(5); yield QUOTA; })() }) },
    session: {
      create: async () => ({ data: { id: S } }),
      prompt: async () => { await stuck; return { data: { info: { role: "assistant", error: { name: "MessageAbortedError" } }, parts: [] } }; },
      abort: async () => { aborted = true; release(); return { data: true }; },
      delete: async () => ({ data: true }),
    },
  }) as any;
  const spawn: SpawnFn = () => ({ lines: (async function* () { yield "opencode server listening on http://127.0.0.1:50124"; })(), stderr: Promise.resolve(""), exited: new Promise(() => {}), kill() {} });
  const b = new OpencodeBrain({ id: "opencode", kind: "opencode" }, null, { spawn, client });
  await expect(b.complete({ model: "opencode/free", json: true, messages: [{ role: "user", content: "x" }] })).rejects.toThrow("Free limit reached");
  expect(aborted).toBe(true);
  b.dispose();
});

test("models come from server providers as provider/model ids", () => {
  const ms = providerModels([
    { id: "anthropic", name: "Anthropic", options: {}, models: { "claude-sonnet-5-5": { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", limit: { context: 200000, output: 1 } } } },
    { id: "ollama", name: "Ollama", options: { baseURL: "http://127.0.0.1:11434/v1" }, models: { "gemma": { id: "gemma", name: "Gemma" } } },
  ]);
  expect(ms).toEqual([
    { id: "anthropic/claude-sonnet-5-5", label: "Anthropic · Claude Sonnet 5.5", local: false, contextTokens: 200000 },
    { id: "ollama/gemma", label: "Ollama · Gemma", local: true },
  ]);
  expect(splitModel("openrouter/meta/llama-4")).toEqual({ providerID: "openrouter", modelID: "meta/llama-4" });
  expect(() => splitModel("nope")).toThrow();
});

test("config injection and session rules", () => {
  expect(opencodeConfig(["hifz", "mcp"]).mcp).toEqual({ hifz: { type: "local", command: ["hifz", "mcp"], enabled: true } });
  expect(SESSION_RULES[0]).toEqual({ permission: "*", pattern: "*", action: "deny" });
  expect(SESSION_RULES.slice(1).map((r) => r.permission)).toEqual(["hifz_hifz_search", "hifz_hifz_get", "hifz_hifz_brief"]);
});

function fakeServer() {
  const spawned: { cmd: string[]; env: any }[] = [];
  let killed = 0;
  const spawn: SpawnFn = (cmd, opts) => {
    spawned.push({ cmd, env: opts.env });
    let exit!: (n: number) => void;
    const h: ProcHandle = {
      lines: (async function* () { yield "booting"; yield "opencode server listening on http://127.0.0.1:50123"; })(),
      stderr: Promise.resolve(""), exited: new Promise((r) => (exit = r)), kill() { killed++; exit(0); },
    };
    return h;
  };
  const calls: [string, any][] = [];
  const client = (url: string) => ({
    event: { subscribe: async () => ({ stream: (async function* () { yield* EVENTS; })() }) },
    session: {
      create: async (a: any) => { calls.push(["create", { ...a, url }]); return { data: { id: S } }; },
      promptAsync: async (a: any) => { calls.push(["promptAsync", a]); return { data: undefined }; },
      prompt: async (a: any) => { calls.push(["prompt", a]); return { data: { info: { role: "assistant" }, parts: [{ type: "step-start" }, { type: "text", text: '{"ok":true}' }] } }; },
      abort: async () => ({ data: true }),
      delete: async (a: any) => { calls.push(["delete", a]); return { data: true }; },
    },
    config: { providers: async () => ({ data: { providers: [{ id: "opencode", name: "OpenCode Zen", options: {}, models: { "big-pickle": { id: "big-pickle", name: "Big Pickle" } } }], default: {} } }) },
  }) as any;
  return { spawn, client, spawned, calls, get killed() { return killed; } };
}

test("OpencodeBrain spawns serve once with injected MCP, runs one session per ask, cleans up", async () => {
  const f = fakeServer();
  const b = new OpencodeBrain({ id: "opencode", kind: "opencode" }, ["hifz", "mcp"], { spawn: f.spawn, client: f.client });
  const info = await b.info();
  expect(info.available).toBe(true);
  expect(info.models[0].id).toBe("opencode/big-pickle");
  const evs = await collect(b.ask({ q: "how do perps work?", model: "anthropic/claude-sonnet-5-5" }, { core: fakeCore([]), mcpCommand: ["hifz", "mcp"] }));
  expect(evs.at(-1)).toMatchObject({ type: "done", text: "Perps go via Phoenix [m12]. See [c34]." });
  expect(f.spawned.length).toBe(1);
  expect(f.spawned[0].cmd).toEqual(["opencode", "serve", "--hostname=127.0.0.1", "--port=0"]);
  expect(JSON.parse(f.spawned[0].env.OPENCODE_CONFIG_CONTENT).mcp.hifz.command).toEqual(["hifz", "mcp"]);
  const pa = f.calls.find((c) => c[0] === "promptAsync")![1];
  expect(pa.model).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-5-5" });
  expect(pa.tools.bash).toBe(false);
  expect(f.calls.find((c) => c[0] === "create")![1].url).toBe("http://127.0.0.1:50123");
  await Bun.sleep(0);
  expect(f.calls.some((c) => c[0] === "delete")).toBe(true);

  expect(await b.complete({ model: "opencode/big-pickle", json: true, messages: [{ role: "user", content: "x" }] })).toBe('{"ok":true}');
  // a different MCP command restarts the server
  await collect(b.ask({ q: "q", model: "a/b" }, { core: fakeCore([]), mcpCommand: ["bun", "/other/mcp.ts"] }));
  expect(f.spawned.length).toBe(2);
  expect(f.killed).toBe(1);
  b.dispose();
  expect(f.killed).toBe(2);
});

test("OpencodeBrain reports a server that never listens", async () => {
  const spawn: SpawnFn = () => ({ lines: (async function* () { yield "Error: bad config"; })(), stderr: Promise.resolve("boom"), exited: Promise.resolve(1), kill() {} });
  const b = new OpencodeBrain({ id: "opencode", kind: "opencode" }, null, { spawn });
  const i = await b.info();
  expect(i.available).toBe(false);
  expect(i.error).toContain("bad config");
  const evs = await collect(b.ask({ q: "q", model: "a/b" }, { core: fakeCore([]), mcpCommand: ["hifz", "mcp"] }));
  expect(evs).toEqual([{ type: "error", error: expect.stringContaining("opencode serve exited") }]);
});
