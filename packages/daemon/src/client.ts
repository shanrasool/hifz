// Typed client for the daemon API (docs/api.md). Used by mcp, cli and tests; the app can use it too.
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { HifzError } from "@hifz/core";
import type {
  AgentInfo, AskEvent, ChunkView, GraphEdge, GraphNode, HifzEvent, InboxItem, Kind, LaunchSpec, Memory, MemoryRef, ModelChoice,
  Project, ProviderInfo, ReindexResult, Run, RunRequest, RunStatus, Scope, SearchHit, SessionSummary, Status, WriteInput, WriteResult,
} from "@hifz/core";
import type { CaptureJob, DaemonInfo, ModelTask } from "./types.ts";

const CODE_OF: Record<number, HifzError["code"]> = { 400: "bad_input", 422: "secret", 404: "not_found", 409: "conflict", 503: "unavailable", 403: "denied", 401: "denied" };

export interface SearchQuery {
  project?: string; area?: string; kind?: Kind; limit?: number; mode?: "keyword" | "hybrid"; docs?: boolean;
  cwd?: string; // hifz extension: boost the scope of this dir
}
export type RunCreate = Omit<RunRequest, "mode" | "headless" | "requestedBy"> & Partial<Pick<RunRequest, "mode" | "headless" | "requestedBy">> & { requesterCwd?: string };

// network-level failure (daemon gone), as opposed to an API error
export class DaemonUnreachable extends Error {}
// the daemon answered but rejected our token: it restarted with a new one, so re-read daemon.json and reconnect
export class DaemonStale extends DaemonUnreachable {}

export class HifzClient {
  constructor(readonly url: string, readonly token: string, private timeoutMs = 30_000) {}

  static readInfo(home: string): DaemonInfo | null {
    const p = join(home, "daemon.json");
    if (!existsSync(p)) return null;
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
  }

  // null when no daemon.json or the daemon doesn't answer /v1/health
  static async connect(home: string, timeoutMs = 1500): Promise<HifzClient | null> {
    const info = HifzClient.readInfo(home);
    if (!info?.port || !info.token) return null;
    const c = new HifzClient(`http://127.0.0.1:${info.port}`, info.token);
    try { await c.req("GET", "/v1/health", undefined, timeoutMs); return c; } catch { return null; }
  }

  private async raw(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs, signal?: AbortSignal): Promise<Response> {
    const sig = signal ?? (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);
    let res: Response;
    try {
      res = await fetch(this.url + path, {
        method, signal: sig,
        headers: { "x-hifz-token": this.token, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e: any) {
      if (e?.name === "AbortError" && signal?.aborted) throw e;
      throw new DaemonUnreachable(`hifz daemon unreachable at ${this.url}: ${e?.message ?? e}`);
    }
    if (!res.ok) {
      const t = await res.text();
      if (res.status === 401) throw new DaemonStale(`hifz daemon at ${this.url} rejected the token (it restarted)`);
      let msg = t, code: HifzError["code"] | undefined;
      try { const j = JSON.parse(t); msg = j.error ?? t; code = j.code; } catch {}
      throw new HifzError(code ?? CODE_OF[res.status] ?? "unavailable", msg || `HTTP ${res.status}`);
    }
    return res;
  }
  private async req<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    return (await this.raw(method, path, body, timeoutMs)).json() as Promise<T>;
  }
  private qs(o: Record<string, unknown>) {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") u.set(k, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
    const s = u.toString();
    return s ? "?" + s : "";
  }
  private id(x: string) { return encodeURIComponent(x); }

  // memory & search
  shutdown() { return this.req<{ ok: boolean; pid: number }>("POST", "/v1/shutdown"); }
  health() { return this.req<{ ok: boolean; version: string; uptimeMs: number; counts: { memories: number; chunks: number; docs: number } }>("GET", "/v1/health"); }
  /** register = false: look up only (an unknown repo is not adopted as a project) */
  scope(cwd: string, o: { register?: boolean } = {}) { return this.req<Scope>("GET", "/v1/scope" + this.qs({ cwd, ...(o.register === false ? { register: "0" } : {}) })); }
  search(q: string, o: SearchQuery = {}) { return this.req<SearchHit[]>("GET", "/v1/search" + this.qs({ q, ...o })); }
  memories(f: { project?: string; kind?: Kind; status?: Status; limit?: number } = {}) { return this.req<Memory[]>("GET", "/v1/memories" + this.qs(f)); }
  memory(id: string) { return this.req<Memory & { chain: MemoryRef[] }>("GET", `/v1/memories/${this.id(id)}`); }
  write(input: WriteInput & { cwd?: string }) { return this.req<WriteResult>("POST", "/v1/memories", input); }
  close(id: string, status: Status) { return this.req<Memory>("POST", `/v1/memories/${this.id(id)}/close`, { status }); }
  edit(id: string, patch: Partial<Pick<Memory, "body" | "tags" | "links" | "area">>) { return this.req<Memory>("PATCH", `/v1/memories/${this.id(id)}`, patch); }
  chunk(id: string, around?: number) { return this.req<ChunkView>("GET", `/v1/chunks/${this.id(id)}` + this.qs({ around })); }
  brief(s: { cwd?: string; project?: string; area?: string }) { return this.req<{ text: string; scope?: Scope }>("GET", "/v1/brief" + this.qs(s)); }
  projects() { return this.req<Project[]>("GET", "/v1/projects"); }
  reindex(o: { project?: string; full?: boolean; cwd?: string } = {}) { return this.req<ReindexResult>("POST", "/v1/reindex", o, 0); }
  graph(project?: string) { return this.req<{ nodes: GraphNode[]; edges: GraphEdge[] }>("GET", "/v1/graph" + this.qs({ project })); }

  // agents & runs
  agents(refresh = false) { return this.req<AgentInfo[]>("GET", "/v1/agents" + this.qs({ refresh: refresh || undefined })); }
  sessions(f: { project?: string; agent?: string; since?: string; limit?: number; refresh?: boolean } = {}) {
    return this.req<SessionSummary[]>("GET", "/v1/sessions" + this.qs({ ...f, refresh: f.refresh || undefined }));
  }
  createRun(r: RunCreate) { return this.req<Run>("POST", "/v1/runs", r); }
  runs(status?: RunStatus) { return this.req<Run[]>("GET", "/v1/runs" + this.qs({ status })); }
  run(id: string) { return this.req<Run>("GET", `/v1/runs/${this.id(id)}`); }
  runOutput(id: string, since = 0) { return this.req<{ text: string; offset: number; done: boolean }>("GET", `/v1/runs/${this.id(id)}/output` + this.qs({ since })); }
  launchSpec(id: string) { return this.req<LaunchSpec>("GET", `/v1/runs/${this.id(id)}/launch`); }
  approve(id: string) { return this.req<Run>("POST", `/v1/runs/${this.id(id)}/approve`); }
  deny(id: string) { return this.req<Run>("POST", `/v1/runs/${this.id(id)}/deny`); }
  stop(id: string) { return this.req<Run>("POST", `/v1/runs/${this.id(id)}/stop`); }
  attach(id: string, b: { terminalId: string; pid: number }) { return this.req<Run>("POST", `/v1/runs/${this.id(id)}/attach`, b); }

  // intelligence
  models() { return this.req<{ providers: ProviderInfo[]; tasks: Record<ModelTask, ModelChoice> }>("GET", "/v1/models", undefined, 0); }
  setModel(task: ModelTask, c: ModelChoice) { return this.req<ModelChoice>("PUT", `/v1/models/${task}`, c); }
  inbox() { return this.req<InboxItem[]>("GET", "/v1/inbox"); }
  acceptInbox(id: string, edits?: Partial<WriteInput>) { return this.req<WriteResult>("POST", `/v1/inbox/${this.id(id)}/accept`, edits ? { edits } : {}); }
  rejectInbox(id: string) { return this.req<{ ok: boolean }>("POST", `/v1/inbox/${this.id(id)}/reject`); }
  capture(job: CaptureJob) { return this.req<{ queued: boolean }>("POST", "/v1/capture", job); }

  async *ask(b: { q: string; project?: string; model?: ModelChoice; cwd?: string }, signal?: AbortSignal): AsyncGenerator<AskEvent> {
    const res = await this.raw("POST", "/v1/ask", b, 0, signal);
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        if (data) yield JSON.parse(data) as AskEvent;
      }
    }
  }

  // subscribe to daemon events; returns the socket (call .close() to stop)
  events(onEvent: (e: HifzEvent) => void, onClose?: () => void): WebSocket {
    const ws = new WebSocket(this.url.replace(/^http/, "ws") + "/v1/events?token=" + encodeURIComponent(this.token));
    ws.onmessage = (m) => { try { onEvent(JSON.parse(String(m.data))); } catch {} };
    if (onClose) ws.onclose = () => onClose();
    return ws;
  }
}
