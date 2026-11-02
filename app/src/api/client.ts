import type {
  AgentId, AgentInfo, Alert, AskEvent, ChunkView, DelegationPolicy, GraphEdge, GraphNode, Health, HifzEvent, InboxItem, Kind, LaunchSpec, Lesson, Memory,
  MemoryWithChain, ModelChoice, ModelsInfo, ModelTask, Project, Run, RunOutput, RunRequest, RunWithLaunch, SearchHit,
  SessionSummary, Status, TranscriptPage, WriteInput, WriteResult,
} from "../types";
import { daemonAsk, daemonHttp, daemonInfo, inTauri, type DaemonInfo } from "./tauri";
import { createMockApi } from "./mock";

export interface SearchQuery { q: string; project?: string; area?: string; kind?: Kind; limit?: number; mode?: "keyword" | "hybrid"; docs?: boolean }
export type MemoryPatch = Partial<Pick<Memory, "body" | "tags" | "links" | "area">>;

/** Everything the UI needs from the daemon (docs/api.md). Implemented live (Tauri → daemon) and by the mock layer. */
export interface Api {
  readonly mode: "live" | "mock";
  health(): Promise<Health>;
  search(q: SearchQuery): Promise<SearchHit[]>;
  memories(f?: { project?: string; kind?: Kind; status?: Status; limit?: number }): Promise<Memory[]>;
  memory(id: string): Promise<MemoryWithChain>;
  write(input: WriteInput): Promise<WriteResult>;
  close(id: string, status: Status): Promise<Memory>;
  edit(id: string, patch: MemoryPatch): Promise<Memory>;
  chunk(id: string, around?: number): Promise<ChunkView>;
  projects(): Promise<Project[]>;
  graph(project?: string): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }>;
  agents(): Promise<AgentInfo[]>;
  sessions(f?: { project?: string; agent?: string; since?: string; limit?: number }): Promise<SessionSummary[]>;
  runs(status?: string): Promise<RunWithLaunch[]>;
  createRun(req: RunRequest): Promise<RunWithLaunch>;
  runAction(id: string, action: "approve" | "deny" | "stop"): Promise<Run>;
  runOutput(id: string, since?: number): Promise<RunOutput>;
  /** Adapter-built argv/env for an interactive run (status starting|running). */
  runLaunch(id: string): Promise<LaunchSpec>;
  /** Session log for the watch tab. No `since` = the tail only. */
  transcript(agent: AgentId, id: string, o?: { since?: number; tail?: number; cwd?: string }): Promise<TranscriptPage>;
  /** SIGTERM a live agent process the daemon identified (then SIGKILL after a grace period). */
  stopAgent(agent: AgentId, pid: number): Promise<{ ok: boolean; pid: number; runId: string | null }>;
  alerts(): Promise<Alert[]>;
  dismissAlert(id: string): Promise<{ ok: boolean }>;
  lessons(): Promise<Lesson[]>;
  /** Re-read sessions that raised alerts (or one session) with the lesson-only capture prompt. */
  reviewLessons(body?: { agent: AgentId; sessionId: string; cwd: string }): Promise<{ queued: number }>;
  models(): Promise<ModelsInfo>;
  setModel(task: ModelTask, choice: ModelChoice): Promise<ModelChoice>;
  ask(body: { q: string; project?: string; model?: ModelChoice }, onEvent: (e: AskEvent) => void, signal?: AbortSignal): Promise<void>;
  inbox(): Promise<InboxItem[]>;
  acceptInbox(id: string, edits?: Partial<WriteInput>): Promise<WriteResult>;
  rejectInbox(id: string): Promise<{ ok: boolean }>;
  delegation(): Promise<DelegationPolicy>;
  setDelegation(p: DelegationPolicy): Promise<DelegationPolicy>;
  subscribe(cb: (e: HifzEvent) => void, onStatus?: (connected: boolean) => void): () => void;
}

const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};
const enc = encodeURIComponent;

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function liveApi(info: DaemonInfo): Api {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await daemonHttp(method, path, body);
    let data: unknown = null;
    try { data = r.body ? JSON.parse(r.body) : null; } catch { data = r.body; }
    if (r.status >= 400) throw new HttpError(r.status, (data as { error?: string })?.error ?? `HTTP ${r.status}`);
    return data as T;
  }
  const get = <T>(p: string) => call<T>("GET", p);
  const post = <T>(p: string, b?: unknown) => call<T>("POST", p, b ?? {});

  return {
    mode: "live",
    health: () => get("/v1/health"),
    search: ({ q, docs, ...rest }) => get(`/v1/search${qs({ q, ...rest, docs: docs === false ? 0 : 1 })}`),
    memories: (f = {}) => get(`/v1/memories${qs(f)}`),
    memory: (id) => get(`/v1/memories/${enc(id)}`),
    write: (input) => post("/v1/memories", input),
    close: (id, status) => post(`/v1/memories/${enc(id)}/close`, { status }),
    edit: (id, patch) => call("PATCH", `/v1/memories/${enc(id)}`, patch),
    chunk: (id, around) => get(`/v1/chunks/${enc(id)}${qs({ around })}`),
    projects: () => get("/v1/projects"),
    graph: (project) => get(`/v1/graph${qs({ project })}`),
    agents: () => get("/v1/agents"),
    sessions: (f = {}) => get(`/v1/sessions${qs(f)}`),
    runs: (status) => get(`/v1/runs${qs({ status })}`),
    createRun: (req) => post("/v1/runs", req),
    runAction: (id, action) => post(`/v1/runs/${enc(id)}/${action}`),
    runOutput: (id, since) => get(`/v1/runs/${enc(id)}/output${qs({ since })}`),
    runLaunch: (id) => get(`/v1/runs/${enc(id)}/launch`),
    transcript: (agent, id, o = {}) => get(`/v1/sessions/${enc(agent)}/${enc(id)}/transcript${qs(o)}`),
    stopAgent: (agent, pid) => post(`/v1/agents/${enc(agent)}/${pid}/stop`),
    alerts: () => get("/v1/alerts"),
    dismissAlert: (id) => post(`/v1/alerts/${enc(id)}/dismiss`),
    lessons: () => get("/v1/lessons"),
    reviewLessons: (body) => post("/v1/lessons/review", body ?? {}),
    models: () => get("/v1/models"),
    setModel: (task, choice) => call("PUT", `/v1/models/${task}`, choice),
    async ask(body, onEvent, signal) {
      let stopped = false;
      signal?.addEventListener("abort", () => { stopped = true; });
      await daemonAsk(body, (data) => {
        if (stopped) return;
        try { onEvent(JSON.parse(data) as AskEvent); } catch { /* ignore keep-alives */ }
      });
    },
    inbox: () => get("/v1/inbox"),
    acceptInbox: (id, edits) => post(`/v1/inbox/${enc(id)}/accept`, edits ? { edits } : {}),
    rejectInbox: (id) => post(`/v1/inbox/${enc(id)}/reject`),
    delegation: () => get("/v1/config/delegation"),
    setDelegation: (p) => call("PUT", "/v1/config/delegation", p),
    subscribe(cb, onStatus) {
      let ws: WebSocket | null = null;
      let closed = false;
      let delay = 500;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const connect = () => {
        ws = new WebSocket(`ws://127.0.0.1:${info.port}/v1/events?token=${enc(info.token)}`);
        ws.onopen = () => { delay = 500; onStatus?.(true); };
        ws.onmessage = (m) => { try { cb(JSON.parse(String(m.data)) as HifzEvent); } catch { /* ignore */ } };
        ws.onclose = () => {
          onStatus?.(false);
          if (!closed) timer = setTimeout(connect, (delay = Math.min(delay * 2, 10_000)));
        };
      };
      connect();
      return () => { closed = true; clearTimeout(timer); ws?.close(); };
    },
  };
}

/** Live client when running in Tauri with a reachable daemon, otherwise the seeded mock layer. */
export async function connect(): Promise<Api> {
  if (inTauri && !new URLSearchParams(location.search).has("mock")) {
    try {
      const info = await daemonInfo();
      if (info) {
        const api = liveApi(info);
        await api.health();
        return api;
      }
    } catch { /* fall through to mock */ }
  }
  return createMockApi();
}
