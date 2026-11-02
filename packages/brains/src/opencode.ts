// opencode brain: drives `opencode serve` over @opencode-ai/sdk (v2 client, matches opencode 1.18.x).
// The hifz MCP server is injected with OPENCODE_CONFIG_CONTENT={"mcp":{"hifz":{"type":"local","command":[...]}}},
// which opencode merges over the user's own config; its tools appear as hifz_hifz_search / hifz_hifz_get / hifz_hifz_brief.
import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk/v2";
import type { AskContext, AskEvent, Brain, ChatMessage, ModelInfo, ProviderConfig, ProviderInfo } from "@hifz/core";
import { ASK_SYSTEM, JSON_ONLY, clip, parseCitations, renderMessages } from "./prompt.ts";
import { isLocalURL } from "./openai.ts";
import { bunSpawn, type ProcHandle, type SpawnFn } from "./proc.ts";

export const OPENCODE_READ_TOOLS = ["hifz_hifz_search", "hifz_hifz_get", "hifz_hifz_brief"];
const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "llama.cpp", "llamacpp", "local"]);
export const COMPLETE_TIMEOUT_MS = 120_000;

export function opencodeConfig(mcpCommand: string[] | null) {
  return {
    ...(mcpCommand ? { mcp: { hifz: { type: "local", command: mcpCommand, enabled: true } } } : {}),
    permission: { edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" },
  };
}

// Session permission rules: deny everything, then allow the read-only hifz tools (last match wins).
export const SESSION_RULES = [
  { permission: "*", pattern: "*", action: "deny" as const },
  ...OPENCODE_READ_TOOLS.map((t) => ({ permission: t, pattern: "*", action: "allow" as const })),
];
// Built-in tools switched off per prompt (belt and braces with the rules above).
export const DISABLED_TOOLS: Record<string, boolean> = Object.fromEntries(
  ["bash", "edit", "write", "patch", "multiedit", "read", "glob", "grep", "list", "webfetch", "websearch", "codesearch", "task", "todowrite", "todoread", "skill", "question", "lsp"].map((t) => [t, false]));

export function splitModel(id: string): { providerID: string; modelID: string } {
  const i = id.indexOf("/");
  if (i <= 0) throw new Error(`opencode model must be provider/model, got '${id}'`);
  return { providerID: id.slice(0, i), modelID: id.slice(i + 1) };
}

export function providerModels(providers: any[]): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (const p of providers ?? []) {
    const local = LOCAL_PROVIDERS.has(p.id) || isLocalURL(String(p.options?.baseURL ?? ""));
    for (const m of Object.values<any>(p.models ?? {})) {
      out.push({ id: `${p.id}/${m.id}`, label: `${p.name ?? p.id} · ${m.name ?? m.id}`, local, ...(m.limit?.context ? { contextTokens: m.limit.context } : {}) });
    }
  }
  return out;
}

// Maps opencode bus events for one session → AskEvents. Tracks roles and part types so user text and reasoning are skipped.
export function opencodeEventMapper(sessionID: string, t0 = Date.now()) {
  const roles = new Map<string, string>(); // messageID → role
  const partType = new Map<string, string>(); // partID → type
  const emitted = new Map<string, number>(); // text partID → chars emitted
  const toolsSeen = new Set<string>();
  let answer = "", done = false, started = false;
  const text = (partID: string, full: string | null, delta: string | null): AskEvent[] => {
    const had = emitted.get(partID) ?? 0;
    const add = delta ?? (full && full.length > had ? full.slice(had) : "");
    if (!add) return [];
    emitted.set(partID, had + add.length);
    answer += add;
    return [{ type: "delta", text: add }];
  };
  const finish = (): AskEvent[] => {
    done = true;
    const t = answer.trim();
    return [{ type: "citations", ids: parseCitations(t) }, { type: "done", text: t, ms: Date.now() - t0 }];
  };
  return {
    get done() { return done; },
    get answer() { return answer; },
    map(ev: any): AskEvent[] {
      if (done || !ev?.type) return [];
      const p = ev.properties ?? ev.data ?? {};
      const sid = p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID;
      if (sid !== sessionID) return [];
      switch (ev.type) {
        case "message.updated":
          roles.set(p.info.id, p.info.role);
          if (p.info.role === "assistant") started = true;
          if (p.info.role === "assistant" && p.info.error) {
            done = true;
            return [{ type: "error", error: errText(p.info.error) }];
          }
          return [];
        case "message.part.updated": {
          const part = p.part;
          partType.set(part.id, part.type);
          if (roles.get(part.messageID) === "user") return [];
          if (part.type === "text" && !part.synthetic && !part.ignored) return text(part.id, part.text ?? "", null);
          if (part.type === "tool" && part.state?.status && part.state.status !== "pending" && !toolsSeen.has(part.callID)) {
            toolsSeen.add(part.callID);
            const name = String(part.tool).replace(/^hifz_hifz_/, "");
            const out: AskEvent[] = [{ type: "tool", name, input: JSON.stringify(part.state.input ?? {}) }];
            if (name === "search" && part.state.input?.q) out.push({ type: "status", text: `searching '${part.state.input.q}'` });
            return out;
          }
          if (part.type === "tool" && part.state?.status === "error") return [{ type: "status", text: `tool error: ${clip(String(part.state.error), 160)}` }];
          return [];
        }
        case "message.part.delta":
          if (p.field === "text" && partType.get(p.partID) === "text" && roles.get(p.messageID) !== "user") return text(p.partID, null, p.delta);
          return [];
        case "permission.asked":
          done = true;
          return [{ type: "error", error: `opencode asked for permission '${p.permission}' — hifz asks are read-only, denied` }];
        case "session.error":
          done = true;
          return [{ type: "error", error: errText(p.error) }];
        case "session.status": {
          const fatal = fatalRetry(ev, sessionID);
          if (fatal) { done = true; return [{ type: "error", error: fatal }]; }
          if (p.status?.type === "busy") started = true;
          return p.status?.type === "idle" ? (started ? finish() : []) : p.status?.type === "retry" ? [{ type: "status", text: `retrying: ${clip(String(p.status.message), 120)}` }] : [];
        }
        case "session.idle":
          return started ? finish() : [];
      }
      return [];
    },
  };
}

// A retry that carries an `action` (e.g. free_tier_limit: "subscribe to Go") needs a human; opencode would retry it forever.
export function fatalRetry(ev: any, sessionID: string): string | null {
  const p = ev?.properties ?? {};
  if (ev?.type !== "session.status" || p.sessionID !== sessionID || p.status?.type !== "retry" || !p.status.action) return null;
  return clip(`${p.status.action.title ?? p.status.action.reason ?? "opencode"}: ${p.status.message ?? ""}`, 300);
}

const errText = (e: any) => clip(String(e?.data?.message ?? e?.message ?? e?.name ?? JSON.stringify(e ?? "opencode error")), 500);

export interface OpencodeDeps { spawn?: SpawnFn; client?: (baseUrl: string) => OpencodeClient }

export class OpencodeBrain implements Brain {
  readonly kind = "opencode" as const;
  readonly id: string;
  private bin: string;
  private server: { url: string; proc: ProcHandle; key: string } | null = null;
  private starting: Promise<string> | null = null;
  constructor(private p: ProviderConfig, private mcpCommand: string[] | null = null, private deps: OpencodeDeps = {}) {
    this.id = p.id;
    this.bin = p.bin ?? "opencode";
  }

  // Starts (or reuses) `opencode serve` on a free 127.0.0.1 port; restarts if the injected MCP command changed.
  async ensureServer(mcpCommand: string[] | null = this.mcpCommand): Promise<string> {
    const key = JSON.stringify(opencodeConfig(mcpCommand));
    if (this.server?.key === key) return this.server.url;
    if (this.starting) { await this.starting.catch(() => {}); if (this.server?.key === key) return this.server.url; }
    this.dispose();
    this.starting = (async () => {
      const proc = (this.deps.spawn ?? bunSpawn)([this.bin, "serve", "--hostname=127.0.0.1", "--port=0"],
        { env: { ...process.env, HIFZ_BRAIN: "1", OPENCODE_CONFIG_CONTENT: key } });
      const url = await waitListening(proc, 20000);
      this.server = { url, proc, key };
      proc.exited.then(() => { if (this.server?.proc === proc) this.server = null; });
      return url;
    })();
    try { return await this.starting; } finally { this.starting = null; }
  }

  dispose() {
    this.server?.proc.kill();
    this.server = null;
  }

  private client(url: string): OpencodeClient {
    return this.deps.client ? this.deps.client(url) : createOpencodeClient({ baseUrl: url });
  }

  async info(): Promise<ProviderInfo> {
    const label = this.p.label ?? "opencode";
    try {
      const c = this.client(await this.ensureServer());
      const r: any = await c.config.providers();
      if (r.error) throw new Error(JSON.stringify(r.error));
      return { id: this.id, kind: this.kind, label, available: true, models: providerModels(r.data?.providers ?? []) };
    } catch (e: any) {
      return { id: this.id, kind: this.kind, label, available: false, models: [], error: clip(String(e?.message ?? e), 300) };
    }
  }

  async complete(req: { model: string; messages: ChatMessage[]; json?: boolean; maxTokens?: number; signal?: AbortSignal }): Promise<string> {
    const { system, prompt } = renderMessages(req.messages);
    const c = this.client(await this.ensureServer());
    const s: any = await c.session.create({ title: "hifz complete", permission: [{ permission: "*", pattern: "*", action: "deny" }] });
    if (s.error || !s.data) throw new Error(`opencode session.create: ${JSON.stringify(s.error)}`);
    const sessionID = s.data.id;
    const onAbort = () => { c.session.abort({ sessionID }).catch(() => {}); };
    req.signal?.addEventListener("abort", onAbort);
    // session.prompt blocks until the session goes idle, which never happens while opencode retries a quota error
    let fatal = "";
    const timer = setTimeout(() => { fatal ||= `opencode complete timed out after ${COMPLETE_TIMEOUT_MS / 1000}s`; onAbort(); }, COMPLETE_TIMEOUT_MS);
    const events: any = await c.event.subscribe().catch(() => null);
    (async () => {
      for await (const ev of (events?.stream ?? []) as AsyncIterable<any>) {
        const why = fatalRetry(ev, sessionID);
        if (why) { fatal ||= why; onAbort(); break; }
      }
    })().catch(() => {});
    try {
      const r: any = await c.session.prompt({ sessionID, model: splitModel(req.model), system: [system, req.json ? JSON_ONLY : ""].filter(Boolean).join("\n") || undefined,
        tools: { ...DISABLED_TOOLS, ...Object.fromEntries(OPENCODE_READ_TOOLS.map((t) => [t, false])) }, parts: [{ type: "text", text: prompt }] });
      if (fatal) throw new Error(fatal);
      if (r.error) throw new Error(`opencode prompt: ${JSON.stringify(r.error)}`);
      if (r.data?.info?.error) throw new Error(errText(r.data.info.error));
      return (r.data?.parts ?? []).filter((p: any) => p.type === "text" && !p.synthetic).map((p: any) => p.text).join("").trim();
    } finally {
      clearTimeout(timer);
      events?.stream?.return?.();
      req.signal?.removeEventListener("abort", onAbort);
      c.session.delete({ sessionID }).catch(() => {});
    }
  }

  async *ask(req: { q: string; model: string; project?: string }, ctx: AskContext): AsyncIterable<AskEvent> {
    let c: OpencodeClient, sessionID = "";
    const project = req.project ?? ctx.here?.project;
    try {
      c = this.client(await this.ensureServer(ctx.mcpCommand));
      this.mcpCommand = ctx.mcpCommand;
      const events = await c.event.subscribe();
      const s: any = await c.session.create({ title: `hifz ask: ${clip(req.q, 60)}`, permission: SESSION_RULES });
      if (s.error || !s.data) throw new Error(`opencode session.create: ${JSON.stringify(s.error)}`);
      sessionID = s.data.id;
      const mapper = opencodeEventMapper(sessionID);
      const onAbort = () => { c.session.abort({ sessionID }).catch(() => {}); };
      ctx.signal?.addEventListener("abort", onAbort);
      const system = ASK_SYSTEM + "\nTools: hifz_hifz_search (q, project?, kind?), hifz_hifz_get (id, around?), hifz_hifz_brief (project?)." + (project ? `\nCurrent project: ${project}.` : "");
      const sent: any = await c.session.promptAsync({ sessionID, model: splitModel(req.model), system, tools: DISABLED_TOOLS, parts: [{ type: "text", text: req.q }] });
      if (sent.error) throw new Error(`opencode prompt: ${JSON.stringify(sent.error)}`);
      try {
        for await (const ev of events.stream as AsyncIterable<any>) {
          for (const out of mapper.map(ev)) yield out;
          if (mapper.done) break;
          if (ctx.signal?.aborted) { yield { type: "error", error: "aborted" }; break; }
        }
        if (!mapper.done && !ctx.signal?.aborted) yield { type: "error", error: "opencode event stream ended early" };
      } finally {
        ctx.signal?.removeEventListener("abort", onAbort);
        (events.stream as any).return?.();
      }
    } catch (e: any) {
      yield { type: "error", error: clip(String(e?.message ?? e), 500) };
    } finally {
      if (sessionID) this.client(this.server?.url ?? "").session.delete({ sessionID }).catch(() => {});
    }
  }
}

async function waitListening(proc: ProcHandle, timeoutMs: number): Promise<string> {
  let seen = "";
  const it = proc.lines[Symbol.asyncIterator]();
  const found = (async () => {
    for (let r = await it.next(); !r.done; r = await it.next()) {
      seen += r.value + "\n";
      const m = r.value.match(/listening on\s+(https?:\/\/\S+)/i);
      if (m) {
        (async () => { while (!(await it.next()).done) {} })().catch(() => {}); // keep draining stdout
        return m[1].replace(/\/+$/, "");
      }
    }
    throw new Error(`opencode serve exited: ${clip(seen + (await proc.stderr), 400)}`);
  })();
  let timer: Timer | undefined;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`opencode serve not listening after ${timeoutMs}ms`)), timeoutMs); });
  try { return await Promise.race([found, timeout]); }
  catch (e) { proc.kill(); throw e; }
  finally { clearTimeout(timer); }
}
