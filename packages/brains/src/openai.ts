// OpenAI-compatible brain: Ollama, llama-server, LM Studio, vLLM, any remote /v1 endpoint.
// ask() runs our own tool loop (search/get/list/brief on ctx.core); models that reject tools get retrieve-then-answer.
import type { AskContext, AskEvent, Brain, ChatMessage, ModelInfo, ProviderConfig, ProviderInfo } from "@hifz/core";
import { ASK_SYSTEM, JSON_ONLY, clip, parseCitations, stripThink, thinkFilter } from "./prompt.ts";
import { TOOL_DEFS, retrieveContext, runTool } from "./tools.ts";

export const MAX_STEPS = 6;
export const LLAMA_SERVER = Bun.which("llama-server") ?? "llama-server";

export function v1Base(baseURL: string): string {
  const b = baseURL.replace(/\/+$/, "");
  return /\/v\d+$/.test(b) ? b : b + "/v1";
}
export const isOllama = (p: Pick<ProviderConfig, "id" | "baseURL">) => p.id === "ollama" || /:11434(\/|$)/.test(p.baseURL ?? "");
export function isLocalURL(u: string): boolean {
  try {
    const h = new URL(u).hostname;
    return h === "localhost" || h === "::1" || h === "[::1]" || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h.endsWith(".local");
  } catch { return false; }
}
export function defaultBaseURL(p: ProviderConfig): string {
  return p.baseURL ?? (p.id === "ollama" ? "http://127.0.0.1:11434" : p.id === "lmstudio" ? "http://127.0.0.1:1234" : "http://127.0.0.1:8080");
}
export function authHeaders(p: ProviderConfig): Record<string, string> {
  const key = p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined;
  return { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) };
}

// Args for running a GGUF behind llama-server's OpenAI API (e.g. MiniCPM5-2B); element 0 is the binary.
export function llamaServerCommand(modelPath: string, port: number): string[] {
  const alias = (modelPath.split("/").pop() ?? "model").replace(/\.gguf$/i, "");
  return [LLAMA_SERVER, "-m", modelPath, "--host", "127.0.0.1", "--port", String(port), "--jinja", "-c", "16384", "-ngl", "99", "-np", "1", "--alias", alias];
}

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type WireMsg = { role: string; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string };

export class ToolsUnsupported extends Error {}

// Yields parsed `data:` payloads of an SSE body.
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of body as any as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const d = line.slice(5).trim();
      if (d === "[DONE]") return;
      try { yield JSON.parse(d); } catch {}
    }
  }
}

// Accumulates streamed chat-completion chunks: content deltas + tool_call fragments by index.
export function chunkAccumulator() {
  const calls: ToolCall[] = [];
  let content = "", finish: string | null = null;
  return {
    push(chunk: any): string {
      const ch = chunk?.choices?.[0];
      if (!ch) return "";
      if (ch.finish_reason) finish = ch.finish_reason;
      const d = ch.delta ?? ch.message ?? {};
      for (const tc of d.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        const c = (calls[i] ??= { id: tc.id ?? `call_${i}`, type: "function", function: { name: "", arguments: "" } });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.function.name += tc.function.name;
        if (tc.function?.arguments) c.function.arguments += typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      }
      const text = typeof d.content === "string" ? d.content : "";
      content += text;
      return text;
    },
    get content() { return content; },
    get calls() { return calls.filter(Boolean); },
    get finish() { return finish; },
  };
}

export function parseArgs(s: string): Record<string, unknown> {
  if (!s.trim()) return {};
  try { const v = JSON.parse(s); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

const looksLikeToolRejection = (status: number, body: string) =>
  status >= 400 && /tool|function/i.test(body) && /support|not|jinja|invalid|unknown|unrecognized|unexpected/i.test(body);

export class OpenAIBrain implements Brain {
  readonly kind = "openai-compatible" as const;
  readonly id: string;
  private base: string;
  constructor(private p: ProviderConfig, private fetchFn: typeof fetch = fetch) {
    this.id = p.id;
    this.base = v1Base(defaultBaseURL(p));
  }

  async info(): Promise<ProviderInfo> {
    const label = this.p.label ?? this.p.id;
    try {
      const r = await this.fetchFn(this.base + "/models", { headers: authHeaders(this.p), signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw new Error(`GET /models ${r.status}`);
      const j: any = await r.json();
      const local = isLocalURL(this.base);
      const models: ModelInfo[] = (j.data ?? j.models ?? []).map((m: any) => ({ id: String(m.id ?? m.name), label: String(m.id ?? m.name), local,
        ...(m.context_length || m.meta?.n_ctx_train ? { contextTokens: Number(m.context_length ?? m.meta.n_ctx_train) } : {}) }));
      return { id: this.id, kind: this.kind, label, available: true, models };
    } catch (e: any) {
      return { id: this.id, kind: this.kind, label, available: false, models: [], error: String(e?.message ?? e) };
    }
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.fetchFn(this.base + "/chat/completions", { method: "POST", headers: authHeaders(this.p), body: JSON.stringify(body), signal });
  }

  async complete(req: { model: string; messages: ChatMessage[]; json?: boolean; maxTokens?: number; signal?: AbortSignal }): Promise<string> {
    const messages = req.json ? withJsonHint(req.messages) : req.messages;
    // Ollama: thinking models (MiniCPM5, qwen3) otherwise spend the whole max_tokens budget reasoning and return no content.
    const body: Record<string, unknown> = { model: req.model, messages, stream: false, temperature: 0.2, ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
      ...(isOllama(this.p) ? { reasoning_effort: "none" } : {}) };
    let r = await this.post(req.json ? { ...body, response_format: { type: "json_object" } } : body, req.signal);
    if (!r.ok && req.json && r.status < 500) r = await this.post(body, req.signal); // server without response_format
    if (!r.ok) throw new Error(`${this.id} chat ${r.status}: ${clip(await r.text(), 300)}`);
    const j: any = await r.json();
    return stripThink(String(j.choices?.[0]?.message?.content ?? "")).trim();
  }

  // One streamed chat step. Throws ToolsUnsupported when the server/model refuses the tools param.
  private async *step(model: string, messages: WireMsg[], tools: boolean, signal?: AbortSignal) {
    const r = await this.post({ model, messages, stream: true, temperature: 0.2, ...(tools ? { tools: TOOL_DEFS, tool_choice: "auto" } : {}) }, signal);
    if (!r.ok) {
      const t = await r.text();
      if (tools && looksLikeToolRejection(r.status, t)) throw new ToolsUnsupported(t);
      throw new Error(`${this.id} chat ${r.status}: ${clip(t, 300)}`);
    }
    const acc = chunkAccumulator();
    if (r.body) for await (const chunk of sseData(r.body)) { const d = acc.push(chunk); if (d) yield d; }
    return acc;
  }

  async *ask(req: { q: string; model: string; project?: string }, ctx: AskContext): AsyncIterable<AskEvent> {
    const t0 = Date.now();
    const project = req.project ?? ctx.here?.project;
    const filter = thinkFilter();
    let answer = "";
    const emit = (d: string): AskEvent[] => { const t = filter(d); answer += t; return t ? [{ type: "delta", text: t }] : []; };
    const messages: WireMsg[] = [
      { role: "system", content: ASK_SYSTEM + (project ? `\nCurrent project: ${project}.` : "") },
      { role: "user", content: req.q },
    ];
    try {
      let useTools = true;
      for (let stepNo = 0; ; stepNo++) {
        const last = stepNo >= MAX_STEPS;
        if (last && useTools) messages.push({ role: "user", content: "Tool budget used up. Answer now from what you found, with citations, or say \"not in memory\"." });
        let acc: ReturnType<typeof chunkAccumulator>;
        try {
          const it = this.step(req.model, messages, useTools && !last, ctx.signal);
          let n = await it.next();
          while (!n.done) { yield* emit(n.value); n = await it.next(); }
          acc = n.value;
        } catch (e) {
          if (!(e instanceof ToolsUnsupported) || stepNo > 0) throw e;
          useTools = false;
          yield { type: "status", text: "model has no tool calling; retrieving context first" };
          yield { type: "tool", name: "search", input: JSON.stringify({ q: req.q, project }) };
          const c = await retrieveContext(req.q, ctx.core, project, ctx.here);
          messages[1] = { role: "user", content: c.text
            ? `Memory context (cite these ids):\n${c.text}\n\nQuestion: ${req.q}`
            : `Memory context: (no hits)\n\nQuestion: ${req.q}` };
          stepNo = MAX_STEPS - 1; // next iteration is a single tool-less answer
          continue;
        }
        const calls = acc.calls.filter((c) => c.function.name);
        if (!useTools || last || !calls.length) break;
        messages.push({ role: "assistant", content: acc.content || null, tool_calls: calls });
        for (const c of calls) {
          const args = parseArgs(c.function.arguments);
          yield { type: "tool", name: c.function.name, input: JSON.stringify(args) };
          if (c.function.name === "search") yield { type: "status", text: `searching '${String(args.q ?? "")}'` };
          let out: string;
          try { out = await runTool(c.function.name, args, ctx.core, project, ctx.here); }
          catch (e: any) { out = `error: ${e?.message ?? e}`; }
          messages.push({ role: "tool", tool_call_id: c.id, content: clip(out, 12000) });
        }
      }
      const rest = filter("", true);
      if (rest) { answer += rest; yield { type: "delta", text: rest }; }
      yield { type: "citations", ids: parseCitations(answer) };
      yield { type: "done", text: answer.trim(), ms: Date.now() - t0 };
    } catch (e: any) {
      yield { type: "error", error: ctx.signal?.aborted ? "aborted" : String(e?.message ?? e) };
    }
  }
}

function withJsonHint(messages: ChatMessage[]): ChatMessage[] {
  const i = messages.findIndex((m) => m.role === "system");
  if (i < 0) return [{ role: "system", content: JSON_ONLY }, ...messages];
  return messages.map((m, j) => (j === i ? { ...m, content: m.content + "\n" + JSON_ONLY } : m));
}
