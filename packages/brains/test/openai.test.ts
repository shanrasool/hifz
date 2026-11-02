import { expect, test } from "bun:test";
import { OpenAIBrain, chunkAccumulator, isLocalURL, llamaServerCommand, v1Base } from "../src/openai.ts";
import { collect, fakeCore, mem, sse } from "./fakes.ts";

type Req = { url: string; body: any };
function fakeFetch(handler: (r: Req, n: number) => Response) {
  const reqs: Req[] = [];
  const fn = (async (url: any, init?: any) => {
    const r = { url: String(url), body: init?.body ? JSON.parse(init.body) : null };
    reqs.push(r);
    return handler(r, reqs.length - 1);
  }) as unknown as typeof fetch;
  return { fn, reqs };
}

const core = fakeCore([mem("m12", "Perps route through Phoenix because of deeper books.", { key: "perps-venue" }), mem("m13", "Phoenix fees are 2bps.")]);

test("base URL and locality helpers", () => {
  expect(v1Base("http://127.0.0.1:11434")).toBe("http://127.0.0.1:11434/v1");
  expect(v1Base("http://box:8080/v1/")).toBe("http://box:8080/v1");
  expect(isLocalURL("http://127.0.0.1:8080/v1")).toBe(true);
  expect(isLocalURL("http://192.168.1.20:8080")).toBe(true);
  expect(isLocalURL("https://api.together.xyz/v1")).toBe(false);
  expect(llamaServerCommand("/models/MiniCPM5-2B-Q8_0.gguf", 8091)).toEqual(["/opt/homebrew/bin/llama-server", "-m", "/models/MiniCPM5-2B-Q8_0.gguf", "--host", "127.0.0.1", "--port", "8091", "--jinja", "-c", "16384", "-ngl", "99", "-np", "1", "--alias", "MiniCPM5-2B-Q8_0"]);
});

test("accumulator joins tool-call fragments by index", () => {
  const a = chunkAccumulator();
  a.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "sea", arguments: '{"q":' } }] } }] });
  a.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "rch", arguments: '"perps"}' } }, { index: 1, id: "call_b", function: { name: "brief", arguments: "{}" } }] } }] });
  a.push({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
  expect(a.calls).toEqual([{ id: "call_a", type: "function", function: { name: "search", arguments: '{"q":"perps"}' } }, { id: "call_b", type: "function", function: { name: "brief", arguments: "{}" } }]);
  expect(a.finish).toBe("tool_calls");
});

test("ask runs the tool loop: search → get → answer with citations", async () => {
  const f = fakeFetch((r, n) => {
    if (n === 0) return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "search", arguments: '{"q":"phoenix perps"}' } }] } }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] }]);
    if (n === 1) return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "get", arguments: '{"id":"m12"}' } }] } }] }]);
    return sse([{ choices: [{ delta: { content: "<think>ok</think>Perps route via Phoenix " } }] }, { choices: [{ delta: { content: "[m12]." }, finish_reason: "stop" }] }]);
  });
  const b = new OpenAIBrain({ id: "ollama", kind: "openai-compatible" }, f.fn);
  const evs = await collect(b.ask({ q: "where do perps route?", model: "gemma", project: "ghost-ai" }, { core, mcpCommand: [] }));
  expect(evs.filter((e) => e.type === "tool")).toEqual([{ type: "tool", name: "search", input: '{"q":"phoenix perps"}' }, { type: "tool", name: "get", input: '{"id":"m12"}' }]);
  expect(evs.slice(-2)).toEqual([{ type: "citations", ids: ["m12"] }, { type: "done", text: "Perps route via Phoenix [m12].", ms: expect.any(Number) }]);
  expect(f.reqs[0].url).toBe("http://127.0.0.1:11434/v1/chat/completions");
  expect(f.reqs[0].body.tools.length).toBe(4);
  expect(f.reqs[0].body.messages[0].content).toContain("[m12]");
  const third = f.reqs[2].body.messages;
  expect(third.map((m: any) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "tool"]);
  expect(third[3].content).toContain("[m12] decision perps-venue");
  expect(third[3].tool_call_id).toBe("c1");
});

test("ask caps the loop at 6 tool steps then forces an answer without tools", async () => {
  const f = fakeFetch((r) => r.body.tools
    ? sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "search", arguments: '{"q":"x"}' } }] } }] }])
    : sse([{ choices: [{ delta: { content: "not in memory" } }] }]));
  const evs = await collect(new OpenAIBrain({ id: "x", kind: "openai-compatible", baseURL: "http://h:1" }, f.fn).ask({ q: "x", model: "m" }, { core, mcpCommand: [] }));
  expect(f.reqs.length).toBe(7);
  expect(f.reqs[6].body.tools).toBeUndefined();
  expect(evs.at(-1)).toMatchObject({ type: "done", text: "not in memory" });
});

test("model that rejects tools falls back to retrieve-then-answer", async () => {
  const f = fakeFetch((r) => r.body.tools
    ? new Response(JSON.stringify({ error: { message: "registry.ollama.ai/library/gemma does not support tools" } }), { status: 400 })
    : sse([{ choices: [{ delta: { content: "Phoenix [m12], fees 2bps [m13]." } }] }]));
  const evs = await collect(new OpenAIBrain({ id: "ollama", kind: "openai-compatible" }, f.fn).ask({ q: "phoenix", model: "gemma" }, { core, mcpCommand: [] }));
  expect(evs[0]).toEqual({ type: "status", text: "model has no tool calling; retrieving context first" });
  expect(f.reqs.length).toBe(2);
  expect(f.reqs[1].body.messages[1].content).toContain("[m12] decision perps-venue");
  expect(f.reqs[1].body.messages[1].content).toContain("Question: phoenix");
  expect(evs.at(-2)).toEqual({ type: "citations", ids: ["m12", "m13"] });
});

test("non-tool HTTP errors surface as error events", async () => {
  const f = fakeFetch(() => new Response("model not found", { status: 404 }));
  const evs = await collect(new OpenAIBrain({ id: "ollama", kind: "openai-compatible" }, f.fn).ask({ q: "x", model: "nope" }, { core, mcpCommand: [] }));
  expect(evs).toEqual([{ type: "error", error: "ollama chat 404: model not found" }]);
});

test("complete: json mode retries without response_format; info lists /v1/models", async () => {
  const f = fakeFetch((r, n) => {
    if (r.url.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "minicpm5-2b", meta: { n_ctx_train: 32768 } }] });
    if (n === 0) return new Response("response_format not supported", { status: 400 });
    return Response.json({ choices: [{ message: { content: '<think>x</think>{"a":1}' } }] });
  });
  const b = new OpenAIBrain({ id: "minicpm", kind: "openai-compatible", baseURL: "http://127.0.0.1:8091" }, f.fn);
  expect(await b.complete({ model: "minicpm5-2b", json: true, messages: [{ role: "user", content: "hi" }] })).toBe('{"a":1}');
  expect(f.reqs[0].body.response_format).toEqual({ type: "json_object" });
  expect(f.reqs[1].body.response_format).toBeUndefined();
  expect(f.reqs[1].body.messages[0].role).toBe("system");
  expect(f.reqs[0].body.reasoning_effort).toBeUndefined(); // only sent to Ollama
  const o = fakeFetch(() => Response.json({ choices: [{ message: { content: "{}" } }] }));
  await new OpenAIBrain({ id: "ollama", kind: "openai-compatible" }, o.fn).complete({ model: "minicpm", json: true, messages: [{ role: "user", content: "hi" }] });
  expect(o.reqs[0].body.reasoning_effort).toBe("none");
  const i = await b.info();
  expect(i).toEqual({ id: "minicpm", kind: "openai-compatible", label: "minicpm", available: true, models: [{ id: "minicpm5-2b", label: "minicpm5-2b", local: true, contextTokens: 32768 }] });
  const down = await new OpenAIBrain({ id: "d", kind: "openai-compatible" }, (async () => { throw new Error("ECONNREFUSED"); }) as any).info();
  expect(down).toMatchObject({ available: false, error: "ECONNREFUSED" });
});
