// Mirror of packages/core/src/types.ts (the app must not import packages/*).
// Keep in sync by copying; app-only additions live at the bottom.


// ---------- memories ----------
export const KINDS = ["decision", "fact", "status", "todo", "preference", "feedback", "reference"] as const;
export type Kind = (typeof KINDS)[number];
export const STATUSES = ["active", "superseded", "done", "deleted"] as const;
export type Status = (typeof STATUSES)[number];
export const GLOBAL_PROJECT = "*"; // stored in vault folder `_global`

export interface MemorySource {
  agent?: string; // claude | codex | opencode | gemini | agy | cursor | ui | cli | capture | import
  via?: string; // mcp | cli | http | hook | inbox
  session?: string;
}

export interface Memory {
  id: string; // ^m[0-9a-z]{1,12}$
  project: string; // project name or "*"
  area: string; // first-level dir inside project, or ""
  kind: Kind;
  key: string; // stable topic slug, "" if none
  status: Status;
  tags: string[];
  supersedes: string | null;
  links: string[]; // "m12" | "file:<path>" | "commit:<sha>" | "session:<agent>:<id>" | "url:<u>"
  source: MemorySource;
  created: string; // ISO-8601 UTC, seconds precision, trailing Z
  updated: string;
  body: string;
}

export interface MemoryRef { id: string; status: Status; updated: string; body: string }

export interface WriteInput {
  kind: Kind;
  body: string;
  key?: string;
  project?: string;
  area?: string;
  tags?: string[] | string; // string = comma separated
  links?: string[];
  source?: MemorySource;
}
export interface WriteResult { id: string; superseded: string | null; memory: Memory }

export type VaultOp = "write" | "supersede" | "close" | "edit" | "import";

// Implemented in packages/core/src/vault. One file per memory id, git-committed per op.
export interface VaultStore {
  readonly root: string;
  read(id: string): Memory | null;
  all(): Memory[]; // every file, any status
  save(memories: Memory[], op: VaultOp, message?: string): void; // write files + one git commit
  newId(): string;
  changedSinceCommit(): string[]; // ids of hand-edited / added files not yet committed
  commitPending(message: string): void;
}

// ---------- scope / projects / config ----------
export interface Scope { project: string; area: string }

export interface Project {
  name: string;
  root: string; // absolute
  discovered: boolean; // true = auto-discovered, false = from config
  docGlobs: string[];
  exclude: string[];
  counts?: { memories: number; docs: number; chunks: number };
}

export type ProviderKind = "claude" | "opencode" | "openai-compatible";
export interface ModelChoice { provider: string; model: string } // provider = ProviderConfig.id

export interface ProviderConfig {
  id: string; // "claude" | "opencode" | "ollama" | "minicpm" | ...
  kind: ProviderKind;
  label?: string;
  baseURL?: string; // openai-compatible
  apiKeyEnv?: string; // env var holding the key, never the key itself
  bin?: string; // claude / opencode binary override
}

export type PermissionMode = "default" | "plan" | "accept-edits" | "auto";

export interface HifzConfig {
  home: string;
  discovery: { auto: boolean; roots: string[]; markers: string[] }; // markers e.g. [".git", "package.json"]
  projects: Record<string, { path: string; docGlobs?: string[]; exclude?: string[] }>;
  skipDirs: string[];
  daemon: { port: number };
  models: { search: ModelChoice; capture: ModelChoice; embed: ModelChoice };
  providers: ProviderConfig[];
  delegation: {
    maxDepth: number;
    defaultMode: PermissionMode;
    autoRequiresApproval: boolean; // always true unless user flips it
    allow: { from: string; to: string; mode: PermissionMode; sameProject?: boolean }[]; // pre-approved pairs
  };
  capture: { enabled: boolean; minChars: number };
}

// ---------- index / search ----------
export interface Chunk { id: number; path: string; project: string; area: string; heading: string; line: number; body: string }

export interface ChunkView {
  id: string; // "c123"
  project: string; area: string; path: string; abs: string; heading: string; line: number;
  rows: { id: number; heading: string; line: number; body: string }[];
  fileChunks: number;
}

export interface SearchOpts {
  project?: string; area?: string; kind?: Kind; limit?: number;
  here?: Scope; // boost current scope
  docs?: boolean; // include doc chunks (default true)
  mode?: "keyword" | "hybrid";
}

export type SearchHit =
  | { type: "memory"; id: string; score: number; project: string; area: string; kind: Kind; key: string; body: string; updated: string }
  | { type: "chunk"; id: string; score: number; project: string; area: string; path: string; line: number; heading: string; snip: string };

export interface ReindexResult { seen: number; changed: number; removed: number; memories: number; embedded: number; ms: number }

export interface GraphNode { id: string; type: "memory" | "file" | "commit" | "session"; label: string; project: string; kind?: Kind }
export interface GraphEdge { from: string; to: string; type: "link" | "supersedes" | "same-key" }

export interface Embedder {
  readonly id: string; // "ollama:qwen3-embedding:0.6b"
  readonly dims: number | null; // null until first call
  embed(texts: string[], kind: "query" | "document"): Promise<Float32Array[]>;
}

// Implemented by packages/core (openCore). The daemon is the only long-lived owner in production.
export interface HifzCore {
  readonly config: HifzConfig;
  readonly vault: VaultStore;
  scopeOf(cwd: string): Scope;
  projects(): Project[];
  search(q: string, opts?: SearchOpts): Promise<SearchHit[]>; // async because hybrid may embed the query
  getMemory(id: string): (Memory & { chain: MemoryRef[] }) | null;
  getChunk(id: string, around?: number): ChunkView | null;
  listMemories(f?: { project?: string; kind?: Kind; status?: Status; limit?: number }): Memory[];
  write(input: WriteInput, here?: Scope): WriteResult; // throws HifzError on validation / secret
  close(id: string, status: Status): Memory;
  edit(id: string, patch: Partial<Pick<Memory, "body" | "tags" | "links" | "area">>): Memory;
  brief(scope: Scope): string;
  reindex(opts?: { project?: string; full?: boolean }): ReindexResult; // docs + git log + vault sync
  embedPending(embedder: Embedder, onProgress?: (done: number, total: number) => void): Promise<number>;
  setEmbedder(embedder: Embedder | null): void;
  graph(project?: string): { nodes: GraphNode[]; edges: GraphEdge[] };
  inbox: InboxStore;
  shutdown(): void;
}

export class HifzError extends Error {
  constructor(public code: "bad_input" | "secret" | "not_found" | "conflict" | "unavailable" | "denied", message: string) { super(message); }
}

// ---------- inbox (auto-capture) ----------
export interface InboxItem {
  id: string; // "i" + base36
  created: string;
  candidate: WriteInput;
  rationale: string; // why the brain thinks this is durable
  confidence: number; // 0..1
  evidence: string; // short transcript excerpt (redacted)
  session: { agent: string; id: string; cwd: string };
  supersedesHint?: string; // existing memory id it would replace
}
export interface InboxStore {
  list(): InboxItem[];
  add(items: Omit<InboxItem, "id" | "created">[]): InboxItem[];
  remove(id: string): InboxItem | null;
}

// ---------- agents / sessions / runs ----------
export type AgentId = "claude" | "codex" | "opencode" | "gemini" | "agy" | "cursor";

export interface ProcInfo { pid: number; ppid: number; cpu: number; rss: number; etime: string; args: string; cwd?: string }

export interface LiveSession {
  agent: AgentId;
  pid: number;
  cwd: string;
  scope: Scope;
  sessionId?: string;
  model?: string;
  lastPrompt?: string;
  lastTool?: string;
  lastToolAt?: string;
  memCalls?: number; // hifz/mem tool calls seen in transcript
  children: ProcInfo[];
  cpu: number;
  rss: number;
  startedAgo: string;
  runId?: string; // set when hifz launched it
  // filled by the daemon's session monitor (live transcript tail), absent when the agent has no readable transcript
  title?: string; // session title (ai-title / first prompt)
  transcriptPath?: string;
  state?: LiveState;
  activity?: ActivityItem[]; // newest last, at most 8
  alerts?: string[]; // ids of open alerts for this session
}

export type LiveState = "working" | "waiting" | "idle" | "stuck";
export interface ActivityItem { t: string; kind: "user" | "assistant" | "tool" | "error"; text: string }

// ---------- self-improvement ----------
export type AlertType = "error-loop" | "repeat" | "correction";
export interface Alert {
  id: string; // `${agent}:${sessionId}:${type}`
  agent: AgentId;
  pid: number;
  sessionId: string;
  cwd: string;
  project: string;
  type: AlertType;
  severity: "warn" | "info";
  summary: string; // one line for cards
  detail: string; // the failing command / error text / user correction (redacted, clipped)
  at: string;
  count: number; // errors in a row, repeats, or corrections
  lessons: { id: string; kind: Kind; body: string }[]; // past lessons/gotchas that match
  runId?: string;
}
export const LESSON_TAG = "lesson";

export interface WiringStatus { mcp: boolean; rules: boolean; hooks: boolean | null; details: string[] } // hooks null = agent has no hook system
export interface WiringChange { file: string; action: "create" | "modify" | "delete" | "none"; summary: string; backup?: string }

export interface AgentInfo {
  id: AgentId;
  label: string;
  installed: boolean;
  bin?: string;
  version?: string;
  wiring: WiringStatus;
  live: LiveSession[];
  permissionModes: PermissionModeInfo[];
}
export interface PermissionModeInfo { mode: PermissionMode; label: string; flags: string[]; requiresApproval: boolean }

export interface SessionSummary {
  agent: AgentId;
  id: string;
  cwd: string;
  scope: Scope;
  started: string;
  ended?: string;
  title?: string; // first real prompt, clipped
  model?: string;
  turns: number;
  toolCalls: number;
  memReads: number;
  memWrites: string[]; // memory ids written during session
  transcriptPath?: string;
}

export type SessionEvent =
  | { t: string; type: "user"; text: string }
  | { t: string; type: "assistant"; text: string; model?: string }
  | { t: string; type: "tool"; name: string; input: string; isMem: boolean }
  | { t: string; type: "tool_result"; name?: string; text: string; isError?: boolean };

export interface RunRequest {
  agent: AgentId;
  prompt: string;
  cwd: string;
  mode: PermissionMode;
  model?: string;
  headless: boolean; // false = interactive terminal in the app
  parentRunId?: string; // set from HIFZ_RUN_PARENT
  requestedBy: string; // agent id or "ui" / "cli"
}
export type RunStatus = "pending_approval" | "denied" | "starting" | "running" | "exited" | "failed" | "stopped";
export interface Run {
  id: string; // "r" + base36
  req: RunRequest;
  status: RunStatus;
  depth: number;
  pid?: number;
  exitCode?: number;
  created: string;
  started?: string;
  ended?: string;
  outputPath: string;
  terminalId?: string; // app PTY id for interactive runs
  approval?: { by: "user" | "policy"; at: string; rule?: string };
}

export interface LaunchSpec { cmd: string; args: string[]; env: Record<string, string>; cwd: string; stdinPrompt?: string }

export interface AgentAdapter {
  readonly id: AgentId;
  readonly label: string;
  readonly permissionModes: PermissionModeInfo[];
  detect(): Promise<{ installed: boolean; bin?: string; version?: string; configPaths: string[] }>;
  wiring(): Promise<WiringStatus>;
  // install/uninstall hifz MCP + rules (+ hooks where supported). dryRun=true MUST NOT touch disk.
  install(opts: { dryRun: boolean; mcpCommand: string[] }): Promise<WiringChange[]>;
  uninstall(opts: { dryRun: boolean }): Promise<WiringChange[]>;
  matchProcess(p: ProcInfo): boolean;
  liveInfo(p: ProcInfo, cwd: string): Promise<Partial<LiveSession>>;
  sessions(opts: { since?: string; cwd?: string; limit?: number }): Promise<SessionSummary[]>;
  transcript(s: SessionSummary, opts?: { fromByte?: number }): Promise<{ events: SessionEvent[]; nextByte: number }>;
  launch(req: RunRequest, env: Record<string, string>): LaunchSpec;
}

// ---------- brains ----------
export interface ModelInfo { id: string; label: string; contextTokens?: number; local: boolean }
export interface ProviderInfo { id: string; kind: ProviderKind; label: string; available: boolean; models: ModelInfo[]; error?: string }

export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }

export type AskEvent =
  | { type: "status"; text: string } // e.g. "searching 'postgres jobs'"
  | { type: "tool"; name: string; input: string }
  | { type: "delta"; text: string } // streamed answer text, citations inline as [m12] / [c34]
  | { type: "citations"; ids: string[] }
  | { type: "done"; text: string; ms: number }
  | { type: "error"; error: string };

export interface AskContext {
  core: Pick<HifzCore, "search" | "getMemory" | "getChunk" | "listMemories" | "brief" | "projects">;
  mcpCommand: string[]; // how to start `hifz mcp`, for brains that bring their own agent loop (claude, opencode)
  here?: Scope;
  signal?: AbortSignal;
}

export interface Brain {
  readonly id: string; // ProviderConfig.id
  readonly kind: ProviderKind;
  info(): Promise<ProviderInfo>;
  complete(req: { model: string; messages: ChatMessage[]; json?: boolean; maxTokens?: number; signal?: AbortSignal }): Promise<string>;
  ask(req: { q: string; model: string; project?: string }, ctx: AskContext): AsyncIterable<AskEvent>;
}

// ---------- events (daemon → clients over WS) ----------
export type HifzEvent =
  | { type: "memory.written"; memory: Memory; superseded: string | null }
  | { type: "memory.closed"; memory: Memory }
  | { type: "index.progress"; phase: "docs" | "embed"; done: number; total: number }
  | { type: "agent.updated"; agents: AgentInfo[] }
  | { type: "run.created" | "run.updated"; run: Run }
  | { type: "run.output"; runId: string; text: string; offset: number }
  | { type: "inbox.added"; items: InboxItem[] }
  | { type: "inbox.resolved"; id: string; accepted: boolean }
  | { type: "alert.raised"; alert: Alert }
  | { type: "alert.cleared"; id: string };

// ---------- app-only (not in core) ----------
export interface Health { ok: boolean; version: string; uptimeMs: number; counts: { memories: number; chunks: number; docs: number } }
export type MemoryWithChain = Memory & { chain: MemoryRef[] };
export interface ModelsInfo { providers: ProviderInfo[]; tasks: { search: ModelChoice; capture: ModelChoice; embed: ModelChoice } }
export type ModelTask = keyof ModelsInfo["tasks"];
export type DelegationPolicy = HifzConfig["delegation"];
export interface RunOutput { text: string; offset: number; done: boolean }
// Proposed contract addition: the daemon returns the adapter's LaunchSpec for interactive runs
// so the app can spawn it in a PTY. Until then the app builds it from AgentInfo.permissionModes.
export type RunWithLaunch = Run & { launch?: LaunchSpec };
/** GET /v1/sessions/:agent/:id/transcript — `next` is the cursor for the following poll. */
export interface TranscriptPage { events: SessionEvent[]; next: number; title: string; live: { pid: number; state: LiveState | null; runId: string | null } | null }
export type Lesson = Memory & { hits: number }; // hits = times the monitor suggested it
