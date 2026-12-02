// Claude brain: headless `claude -p` with the hifz MCP server and only the read-only hifz tools.
import { tmpdir } from "node:os";
import { isPathLike } from "@hifz/core";
import type { AskContext, AskEvent, Brain, ChatMessage, ModelInfo, ProviderConfig, ProviderInfo } from "@hifz/core";
import { ASK_SYSTEM, JSON_ONLY, clip, extractJson, parseCitations, renderMessages } from "./prompt.ts";
import { bunSpawn, type SpawnFn } from "./proc.ts";

export const CLAUDE_MODELS: ModelInfo[] = [
  { id: "default", label: "Claude (account default)", local: false },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", local: false },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", local: false },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", local: false },
  { id: "claude-fable-5-1", label: "Claude Fable 5.1", local: false },
];
export const CLAUDE_READ_TOOLS = ["mcp__hifz__hifz_search", "mcp__hifz__hifz_get", "mcp__hifz__hifz_brief"];
// Hooks off so our own headless sessions don't trigger capture / brief hooks; HIFZ_BRAIN=1 marks them too.
const NO_HOOKS = JSON.stringify({ disableAllHooks: true });

export function mcpConfigJson(mcpCommand: string[]): string {
  const [command, ...args] = mcpCommand;
  return JSON.stringify({ mcpServers: { hifz: { type: "stdio", command, args } } });
}

const modelArgs = (model: string) => (model && model !== "default" ? ["--model", model] : []);

export function claudeAskArgs(model: string, mcpCommand: string[], system: string): string[] {
  return [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    ...modelArgs(model),
    "--mcp-config", mcpConfigJson(mcpCommand), "--strict-mcp-config",
    "--tools", "", // no built-in tools (Bash, Read, Edit…); MCP tools are unaffected
    "--allowedTools", CLAUDE_READ_TOOLS.join(","),
    // claude 2.1 has no "default" mode; dontAsk = everything not in --allowedTools is denied without prompting
    "--permission-mode", "dontAsk",
    "--system-prompt", system,
    "--settings", NO_HOOKS, "--no-session-persistence",
  ];
}

export function claudeCompleteArgs(model: string, system: string): string[] {
  return ["-p", "--output-format", "json", ...modelArgs(model), "--tools", "", "--strict-mcp-config", "--permission-mode", "dontAsk",
    ...(system ? ["--system-prompt", system] : []), "--settings", NO_HOOKS, "--no-session-persistence"];
}

const shortTool = (n: string) => n.replace(/^mcp__hifz__/, "");

// Stateful parser: stream-json lines (with --include-partial-messages) → AskEvents.
export function claudeStreamParser(t0 = Date.now()) {
  let answer = "", streamed = "", finished = false;
  const finish = (text: string, ms: number): AskEvent[] => {
    finished = true;
    return [{ type: "citations", ids: parseCitations(text) }, { type: "done", text, ms }];
  };
  return {
    get finished() { return finished; },
    line(raw: string): AskEvent[] {
      const l = raw.trim();
      if (!l.startsWith("{")) return [];
      let j: any;
      try { j = JSON.parse(l); } catch { return []; }
      const out: AskEvent[] = [];
      switch (j.type) {
        case "system":
          if (j.subtype === "init") {
            const hifz = (j.mcp_servers ?? []).find((s: any) => s.name === "hifz");
            out.push({ type: "status", text: hifz && hifz.status !== "connected" ? `hifz MCP ${hifz.status}` : `claude ${j.model ?? ""} ready`.trim() });
          }
          break;
        case "stream_event": {
          const d = j.event?.type === "content_block_delta" ? j.event.delta : null;
          if (d?.type === "text_delta" && d.text) { streamed += d.text; answer += d.text; out.push({ type: "delta", text: d.text }); }
          break;
        }
        case "assistant":
          for (const b of j.message?.content ?? []) {
            if (b.type === "text" && b.text) {
              if (streamed) streamed = streamed.length > b.text.length ? streamed.slice(b.text.length) : "";
              else { answer += b.text; out.push({ type: "delta", text: b.text }); }
            } else if (b.type === "tool_use") {
              const name = shortTool(String(b.name));
              out.push({ type: "tool", name, input: JSON.stringify(b.input ?? {}) });
              if (/search$/.test(name) && b.input?.q) out.push({ type: "status", text: `searching '${b.input.q}'` });
            }
          }
          break;
        case "user":
          for (const b of j.message?.content ?? []) {
            if (b.type === "tool_result" && b.is_error) {
              const c = typeof b.content === "string" ? b.content : (b.content ?? []).map((x: any) => x.text ?? "").join(" ");
              out.push({ type: "status", text: `tool error: ${clip(c, 160)}` });
            }
          }
          break;
        case "result":
          if (j.is_error || (j.subtype && j.subtype !== "success")) {
            finished = true;
            out.push({ type: "error", error: clip(String(j.result ?? j.subtype ?? "claude error"), 500) });
          } else out.push(...finish(String(j.result ?? answer).trim() || answer.trim(), Number(j.duration_ms ?? Date.now() - t0)));
          break;
      }
      return out;
    },
    // Process ended without a result line.
    end(code: number, stderr: string): AskEvent[] {
      if (finished) return [];
      finished = true;
      if (code === 0 && answer) return finish(answer.trim(), Date.now() - t0);
      return [{ type: "error", error: `claude exited ${code}${stderr.trim() ? ": " + clip(stderr.trim(), 400) : ""}` }];
    },
  };
}

export class ClaudeBrain implements Brain {
  readonly kind = "claude" as const;
  readonly id: string;
  private bin: string;
  constructor(private p: ProviderConfig, private spawn: SpawnFn = bunSpawn) {
    this.id = p.id;
    this.bin = p.bin ?? "claude";
  }

  async info(): Promise<ProviderInfo> {
    const found = isPathLike(this.bin) ? await Bun.file(this.bin).exists() : !!Bun.which(this.bin);
    return { id: this.id, kind: this.kind, label: this.p.label ?? "Claude Code", available: found, models: CLAUDE_MODELS,
      ...(found ? {} : { error: `${this.bin} not found on PATH` }) };
  }

  private env() { return { ...process.env, HIFZ_BRAIN: "1" }; }

  async complete(req: { model: string; messages: ChatMessage[]; json?: boolean; maxTokens?: number; signal?: AbortSignal }): Promise<string> {
    const { system, prompt } = renderMessages(req.messages);
    const proc = this.spawn([this.bin, ...claudeCompleteArgs(req.model, req.json ? (system ? system + "\n" : "") + JSON_ONLY : system)], { stdin: prompt, cwd: tmpdir(), env: this.env() });
    const onAbort = () => proc.kill();
    req.signal?.addEventListener("abort", onAbort);
    try {
      let out = "";
      for await (const l of proc.lines) out += l + "\n";
      const code = await proc.exited;
      let j: any;
      try { j = extractJson(out); } catch { throw new Error(`claude exited ${code}: ${clip((await proc.stderr) || out, 400)}`); }
      if (j?.is_error || code !== 0) throw new Error(`claude: ${clip(String(j?.result ?? (await proc.stderr)), 400)}`);
      return String(j?.result ?? "").trim();
    } finally { req.signal?.removeEventListener("abort", onAbort); }
  }

  async *ask(req: { q: string; model: string; project?: string }, ctx: AskContext): AsyncIterable<AskEvent> {
    const project = req.project ?? ctx.here?.project;
    const system = ASK_SYSTEM + "\nTools: hifz_search (q, project?, kind?), hifz_get (id, around?), hifz_brief (project?)." + (project ? `\nCurrent project: ${project}; pass project="${project}" unless the question is about another one.` : "");
    const proc = this.spawn([this.bin, ...claudeAskArgs(req.model, ctx.mcpCommand, system)], { stdin: req.q, cwd: tmpdir(), env: this.env() });
    const onAbort = () => proc.kill();
    ctx.signal?.addEventListener("abort", onAbort);
    const parser = claudeStreamParser();
    try {
      for await (const l of proc.lines) {
        for (const ev of parser.line(l)) yield ev;
        if (ctx.signal?.aborted) break;
      }
      if (ctx.signal?.aborted) { if (!parser.finished) yield { type: "error", error: "aborted" }; return; }
      yield* parser.end(await proc.exited, await proc.stderr);
    } finally {
      ctx.signal?.removeEventListener("abort", onAbort);
      if (!parser.finished) proc.kill();
    }
  }
}
