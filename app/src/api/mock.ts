// Seeded, self-consistent fake daemon used whenever the real one is unreachable,
// shaped like docs/design/mission-control.dc.html so the UI works standalone.
import type { Api } from "./client";
import type {
  ActivityItem, AgentId, AgentInfo, Alert, AskEvent, ChunkView, DelegationPolicy, HifzEvent, InboxItem, Kind, Lesson, LiveSession, Memory, MemoryRef,
  ModelsInfo, PermissionModeInfo, Project, RunWithLaunch, SearchHit, SessionEvent, SessionSummary,
} from "../types";

const rand = (() => { let a = 0x9e3779b9; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
const NOW = Date.now();
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const MOCK_PROJECTS: [string, number][] = [["atlas", 60], ["atlas-desktop", 54], ["harbor", 63], ["website", 16]];
const AREAS: Record<string, string[]> = { atlas: ["api", "web", "infra", ""], "atlas-desktop": ["app", "core", "release"], harbor: ["contracts", "indexer", "bot", ""], website: ["", "blog"] };

const BODIES: Record<Kind, string[]> = {
  decision: [
    "Use SQLite FTS5 for keyword search; vectors are an optional fused signal, not the primary index.",
    "Keep the {a} layer stateless; all session state lives in the daemon.",
    "Ship {a} behind a feature flag until the migration has run on every machine.",
    "Prefer Bun.spawn over child_process for agent launches (faster startup, typed).",
    "Retries use exponential backoff capped at 30s; never retry on 4xx.",
    "Release builds are signed in CI only; local builds stay unsigned.",
    "Price feeds come from two oracles; reject updates that diverge by more than 1.5%.",
    "Design direction is Mission Control: dark, mono numerals, green accent, no gradients.",
    "Migrations are forward-only; rollbacks ship as new migrations.",
    "{a}: monorepo packages import each other by name only, never by relative path.",
  ],
  fact: [
    "{a} deploys from the main branch via the release workflow; staging mirrors main nightly.",
    "The indexer backfills from block 18,400,000; a full resync takes about 3h.",
    "Local dev uses port 4848 for the daemon and 1420 for the web UI.",
    "{a} tests need Docker running for the Postgres fixture.",
    "The bot rate limit is 30 messages per minute per chat.",
    "Transcripts for Claude live under the projects dir, one JSONL per session.",
    "The {a} build takes ~4 min cold and ~40s warm.",
    "Error budget for the public API is 99.5% monthly.",
    "Embeddings are 1024-dim from qwen3-embedding:0.6b served locally.",
    "The desktop updater checks once per 6h and on launch.",
  ],
  status: [
    "{a} refactor merged; follow-up cleanup PR open for review.",
    "Indexer v2 running in staging, parity check at 99.2%.",
    "Release 1.4 cut; notarization pending.",
    "Search ranking tweak live; watching click-through for a week.",
    "Contracts audit round 2 in progress, findings due Friday.",
  ],
  todo: [
    "Add a health endpoint to the {a} service.",
    "Document the release checklist in RELEASING.md.",
    "Replace the hand-rolled CSV export with the shared exporter.",
    "Rotate the staging API key (expires next month).",
    "Write a regression test for the empty-inbox crash.",
  ],
  preference: ["Terse commit messages, imperative mood, no emoji.", "Prefer small PRs; one concern per PR.", "Ask before running migrations on shared databases."],
  feedback: ["User prefers answers that lead with the result, then the reasoning.", "Don't add docs files unless asked.",
    "When running tests, use bun test — not bun tset or npm test, because the repo has no npm scripts for tests.",
    "When a migration fails on a shared DB, stop and ask — not retry with --force, because it dropped a staging table once."],
  reference: ["Design mockups: docs/design/*.dc.html.", "API contract: docs/api.md.", "Runbook for incidents: docs/runbook.md."],
};
const KIND_COUNTS: [Kind, number][] = [["decision", 65], ["fact", 77], ["status", 26], ["todo", 18], ["preference", 5], ["feedback", 6], ["reference", 4]];

function seedMemories(): Memory[] {
  const kinds: Kind[] = KIND_COUNTS.flatMap(([k, n]) => Array<Kind>(n).fill(k));
  for (let i = kinds.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [kinds[i], kinds[j]] = [kinds[j], kinds[i]]; }
  const owners = MOCK_PROJECTS.flatMap(([p, n]) => Array<string>(n).fill(p));
  while (owners.length < kinds.length) owners.push("*");
  const reserved = new Set([196, 198, 200, 201, 203]);
  const out: Memory[] = [];
  let n = 10;
  const mk = (id: string, project: string, kind: Kind, body: string, ageMs: number, extra: Partial<Memory> = {}): Memory => {
    const t = iso(NOW - ageMs);
    return {
      id, project, kind, body, area: project === "*" ? "" : pick(AREAS[project] ?? [""]), key: "", status: "active", tags: [], supersedes: null, links: [],
      source: { agent: pick(["claude", "claude", "codex", "opencode", "ui", "capture"]), via: "mcp" }, created: t, updated: t, ...extra,
    };
  };
  kinds.forEach((kind, i) => {
    if (i === 0) return; // slot used by the m203 chain head below
    while (reserved.has(n)) n++;
    const project = owners[i];
    const age = rand() < 0.07 ? rand() * 10 * HOUR : Math.pow(rand(), 2) * 60 * DAY + HOUR;
    const body = pick(BODIES[kind]).replace("{a}", project === "*" ? "core" : project);
    out.push(mk(`m${n++}`, project, kind, body, age, kind === "status" ? { key: `${project}-status-${i}` } : kind === "feedback" && /^When /.test(body) ? { tags: ["lesson"] } : {}));
  });
  const chain = [
    [196, "Wave U started on branch wave-u; scope: updater + crash reporter.", 9 * DAY],
    [198, "Wave U updater done; crash reporter in progress (branch wave-u).", 6 * DAY],
    [200, "Wave U code complete pending review (branch wave-u).", 3 * DAY],
    [201, "Wave U review fixes pushed to wave-u (tip 7f3a1e0).", 1 * DAY],
  ] as const;
  let prev: string | null = null;
  for (const [num, body, age] of chain) {
    const id = `m${num}`;
    out.push(mk(id, "atlas-desktop", "status", body, age, { key: "wave-u", area: "release", status: "superseded", supersedes: prev, updated: iso(NOW - age + DAY / 2) }));
    prev = id;
  }
  out.push(mk("m203", "atlas-desktop", "status", "Wave U code complete on branch wave-u (tip 99c19a2), not merged to main.", 25 * MIN,
    { key: "wave-u", area: "release", supersedes: prev, tags: ["release"], links: ["commit:99c19a2"], source: { agent: "claude", via: "mcp", session: "s-claude-3" } }));
  return out;
}

const CHUNKS = [
  ["atlas", "api", "docs/api.md", "Authentication", "Every request carries a bearer token; tokens rotate every 24h."],
  ["atlas", "", "README.md", "Getting started", "Run bun install, then bun dev. The API listens on :8080."],
  ["atlas-desktop", "release", "RELEASING.md", "Signing", "Builds are signed in CI with the release identity; local builds are unsigned."],
  ["atlas-desktop", "app", "docs/updater.md", "Update channel", "The updater polls the stable channel every 6h; beta users get prereleases."],
  ["harbor", "contracts", "contracts/README.md", "Oracles", "Two price oracles; updates diverging more than 1.5% are rejected."],
  ["harbor", "indexer", "indexer/NOTES.md", "Backfill", "Backfill starts at block 18,400,000 and takes about three hours."],
  ["website", "", "content/about.md", "About", "Static site built with Astro; deployed on push to main."],
  ["harbor", "bot", "bot/README.md", "Rate limits", "The bot sends at most 30 messages per minute per chat."],
] as const;

const modes = (auto: string[], plan: string[] = [], edits: string[] = []): PermissionModeInfo[] => [
  { mode: "default", label: "default", flags: [], requiresApproval: false },
  { mode: "plan", label: "plan", flags: plan, requiresApproval: false },
  { mode: "accept-edits", label: "accept edits", flags: edits, requiresApproval: false },
  { mode: "auto", label: "auto (skip permissions)", flags: auto, requiresApproval: true },
];

function seedAgents(): AgentInfo[] {
  const proc = (pid: number, args: string) => ({ pid, ppid: 1, cpu: 0.4, rss: 48_000, etime: "41:02", args });
  const claude: LiveSession = {
    agent: "claude", pid: 31408, cwd: "~/work/scratch", scope: { project: "", area: "" }, sessionId: "s-claude-3", model: "opus-5.5",
    lastPrompt: "radar should be able to be enlarged, use green…", lastTool: "Write canvas/MissionControl.dc.html", lastToolAt: iso(NOW - 20_000),
    memCalls: 3, children: [proc(31502, "node mcp-server")], cpu: 14, rss: 420_000, startedAgo: "41m", runId: "r1",
    title: "Mission Control radar enlarge", state: "working", activity: [],
  };
  const claude2: LiveSession = {
    agent: "claude", pid: 33120, cwd: "~/work/harbor/indexer", scope: { project: "harbor", area: "indexer" }, sessionId: "s-claude-4", model: "sonnet-5.5",
    lastPrompt: "backfill keeps failing on block 18.4M, fix it", lastTool: "Bash: bun tset indexer", lastToolAt: iso(NOW - 8_000),
    memCalls: 1, children: [], cpu: 2, rss: 300_000, startedAgo: "9m", title: "Indexer backfill failure", state: "stuck", activity: [], alerts: ["claude:s-claude-4:error-loop"],
  };
  const codex: LiveSession = { agent: "codex", pid: 8812, cwd: "~", scope: { project: "", area: "" }, children: [proc(8813, "codex app-server"), proc(8814, "codex mcp")], cpu: 0.2, rss: 90_000, startedAgo: "12d" };
  const cursor = (pid: number): LiveSession => ({ agent: "cursor", pid, cwd: "~/work/atlas", scope: { project: "atlas", area: "" }, children: [], cpu: 0.1, rss: 60_000, startedAgo: "7d" });
  const w = (mcp: boolean, hooks: boolean | null = true) => ({ mcp, rules: mcp, hooks: mcp ? hooks : false, details: mcp ? [] : ["hifz MCP not configured"] });
  return [
    { id: "claude", label: "Claude Code", installed: true, bin: "claude", version: "2.4.1", wiring: w(true), live: [claude, claude2], permissionModes: modes(["--dangerously-skip-permissions"], ["--permission-mode", "plan"], ["--permission-mode", "acceptEdits"]) },
    { id: "codex", label: "Codex", installed: true, bin: "codex", version: "0.61.0", wiring: w(true, null), live: [codex], permissionModes: modes(["--dangerously-bypass-approvals-and-sandbox"], ["--sandbox", "read-only"], ["--full-auto"]) },
    { id: "opencode", label: "opencode", installed: true, bin: "opencode", version: "1.2.0", wiring: w(true), live: [], permissionModes: modes([]) },
    { id: "gemini", label: "Gemini CLI", installed: true, bin: "gemini", version: "0.9.0", wiring: w(true, null), live: [], permissionModes: modes(["--yolo"], [], ["--approval-mode", "auto_edit"]) },
    { id: "agy", label: "Antigravity", installed: true, bin: "agy", wiring: w(true, null), live: [], permissionModes: modes(["--yolo"]) },
    { id: "cursor", label: "Cursor", installed: true, bin: "cursor-agent", wiring: w(false), live: [cursor(5120), cursor(5121)], permissionModes: modes(["--force"]) },
  ];
}

function seedSessions(): SessionSummary[] {
  const s = (agent: AgentId, id: string, fromH: number, toH: number | null, title: string, writes: string[] = [], project = "atlas"): SessionSummary => ({
    agent, id, cwd: `~/work/${project}`, scope: { project, area: "" }, started: iso(NOW - fromH * HOUR), ended: toH === null ? undefined : iso(NOW - toH * HOUR),
    title, model: agent === "claude" ? "opus-5.5" : undefined, turns: 12, toolCalls: 40, memReads: 3, memWrites: writes, transcriptPath: undefined,
  });
  return [
    s("claude", "s-claude-1", 8.2, 6.4, "fix updater race on resume", ["m12", "m31"]),
    s("claude", "s-claude-2", 5.2, 4.1, "index perf pass", ["m57"], "harbor"),
    s("claude", "s-claude-3", 0.7, null, "radar should be able to be enlarged", ["m203"], "atlas-desktop"),
    s("codex", "s-codex-1", 6.0, 4.6, "review contracts diff", ["m88"], "harbor"),
    s("opencode", "s-oc-1", 3.6, 2.9, "search ranking experiment", ["m121"]),
    s("agy", "s-agy-1", 0.6, 0.35, "generate orbit image", [], "website"),
  ];
}

function seedInbox(): InboxItem[] {
  const it = (n: number, kind: Kind, body: string, project: string, rationale: string, confidence: number, evidence: string, hint?: string): InboxItem => ({
    id: `i${n}`, created: iso(NOW - n * 17 * MIN), candidate: { kind, body, project, key: hint ? "wave-u" : undefined, source: { agent: "capture", via: "inbox" } },
    rationale, confidence, evidence, session: { agent: "claude", id: "s-claude-3", cwd: `~/work/${project}` }, supersedesHint: hint,
  });
  return [
    it(1, "decision", "UI direction = Mission Control, green accent (#3DD68C), radar can be enlarged to full width.", "atlas-desktop", "User chose between two designs and stated a durable preference.", 0.91, "\"i like the second design but radar should be able to be enlarged, use green\""),
    it(2, "fact", "agy image generation quota resets daily; 429 means wait, not retry.", "website", "Observed error with a stated reset window.", 0.74, "429 quota exhausted · resets 19h47m"),
    it(3, "status", "Wave U merged to main after review; release branch cut.", "atlas-desktop", "Session ended with a merge command.", 0.62, "git merge wave-u → main (fast-forward)", "m203"),
    it(4, "preference", "Keep agent cards terse: one line of tool, one line of prompt.", "*", "Repeated feedback across two sessions.", 0.55, "\"too much text on the cards\""),
    it(5, "todo", "Add sector focus keyboard shortcuts to the radar (⌥1–4).", "atlas-desktop", "Explicit follow-up mentioned but not done.", 0.68, "\"later: ⌥1-4 to focus a sector\""),
  ];
}

const MODELS: ModelsInfo = {
  providers: [
    { id: "claude", kind: "claude", label: "Claude (CLI)", available: true, models: [{ id: "haiku-5", label: "Haiku 5", local: false }, { id: "sonnet-5", label: "Sonnet 5", local: false }, { id: "opus-5.5", label: "Opus 5.5", local: false }] },
    { id: "opencode", kind: "opencode", label: "opencode", available: true, models: [{ id: "openrouter/qwen3-coder", label: "qwen3-coder (openrouter)", local: false }, { id: "ollama/qwen3:8b", label: "qwen3:8b (ollama)", local: true }] },
    { id: "ollama", kind: "openai-compatible", label: "Ollama", available: true, models: [{ id: "qwen3:8b", label: "qwen3:8b", local: true, contextTokens: 32768 }, { id: "qwen3-embedding:0.6b", label: "qwen3-embedding:0.6b", local: true }] },
    { id: "gpu-box", kind: "openai-compatible", label: "GPU box (llama-server)", available: false, models: [], error: "connect ECONNREFUSED 10.0.0.12:8080" },
  ],
  tasks: { search: { provider: "claude", model: "haiku-5" }, capture: { provider: "ollama", model: "qwen3:8b" }, embed: { provider: "ollama", model: "qwen3-embedding:0.6b" } },
};

const LIVE_WRITES: [Kind, string, string][] = [
  ["decision", "atlas-desktop", "Radar dots scale with recency; supersede chains shown under the selected memory."],
  ["fact", "harbor", "Indexer lag alarm fires above 50 blocks for 5 minutes."],
  ["status", "atlas", "Search ranking tweak rolled back; CTR dropped 4%."],
  ["todo", "website", "Compress hero images (largest is 2.1MB)."],
];

// scripted transcripts; live sessions grow while the mock runs
const SCRIPT: Record<string, SessionEvent[]> = {
  "s-claude-3": [
    { t: "", type: "user", text: "radar should be able to be enlarged, use green" },
    { t: "", type: "tool", name: "mcp__hifz__hifz_search", input: "ui radar dashboard", isMem: true },
    { t: "", type: "tool_result", name: "mcp__hifz__hifz_search", text: "m203 * status:wave-u Wave U code complete on branch wave-u…" },
    { t: "", type: "tool", name: "Read", input: "app/src/components/Radar.tsx", isMem: false },
    { t: "", type: "tool_result", name: "Read", text: "210 lines" },
    { t: "", type: "assistant", text: "The radar is fixed at 380px. I'll add an enlarge toggle (R) and switch the accent to green." },
    { t: "", type: "tool", name: "Edit", input: "app/src/components/Radar.tsx", isMem: false },
    { t: "", type: "tool_result", name: "Edit", text: "ok" },
    { t: "", type: "tool", name: "Bash", input: "bun run build", isMem: false },
    { t: "", type: "tool_result", name: "Bash", text: "✓ built in 1.9s" },
  ],
  "s-claude-4": [
    { t: "", type: "user", text: "backfill keeps failing on block 18.4M, fix it" },
    { t: "", type: "tool", name: "Bash", input: "bun tset indexer", isMem: false },
    { t: "", type: "tool_result", name: "Bash", text: "error: Script not found \"tset\"", isError: true },
    { t: "", type: "tool", name: "Bash", input: "bun tset indexer", isMem: false },
    { t: "", type: "tool_result", name: "Bash", text: "error: Script not found \"tset\"", isError: true },
    { t: "", type: "tool", name: "Bash", input: "bun tset indexer", isMem: false },
    { t: "", type: "tool_result", name: "Bash", text: "error: Script not found \"tset\"", isError: true },
  ],
};
const LIVE_STEPS: SessionEvent[] = [
  { t: "", type: "tool", name: "Grep", input: "sweep", isMem: false }, { t: "", type: "tool_result", name: "Grep", text: "3 matches" },
  { t: "", type: "assistant", text: "Hover tooltips are in; checking the enlarged layout next." },
  { t: "", type: "tool", name: "Edit", input: "app/src/styles.css", isMem: false }, { t: "", type: "tool_result", name: "Edit", text: "ok" },
];

export function createMockApi(): Api {
  const memories = seedMemories();
  const agents = seedAgents();
  const sessions = seedSessions();
  let inbox = seedInbox();
  let models = structuredClone(MODELS);
  let delegation: DelegationPolicy = { maxDepth: 2, defaultMode: "default", autoRequiresApproval: true, allow: [{ from: "claude", to: "agy", mode: "accept-edits", sameProject: true }] };
  const runs: RunWithLaunch[] = [
    { id: "r1", req: { agent: "claude", prompt: "", cwd: "~/work/scratch", mode: "default", headless: false, requestedBy: "ui" }, status: "running", depth: 0, pid: 31408, created: iso(NOW - 41 * MIN), started: iso(NOW - 41 * MIN), outputPath: "", terminalId: undefined },
    { id: "r2", req: { agent: "agy", prompt: "Read PROMPTS.md… generate ONE image", cwd: "~/work/website", mode: "accept-edits", model: "gemini-3.8-flash", headless: true, requestedBy: "claude", parentRunId: "r1" }, status: "exited", exitCode: 0, depth: 1, created: iso(NOW - 2 * MIN), started: iso(NOW - 2 * MIN), ended: iso(NOW - 30_000), outputPath: "" },
  ];
  const transcripts: Record<string, SessionEvent[]> = Object.fromEntries(Object.entries(SCRIPT).map(([id, evs]) =>
    [id, evs.map((e, i) => ({ ...e, t: iso(NOW - (evs.length - i) * 40_000) }))]));
  const activityOf = (evs: SessionEvent[]) => evs.flatMap((e): ActivityItem[] =>
    e.type === "tool" ? [{ t: e.t, kind: "tool", text: `${e.name}: ${e.input}` }]
    : e.type === "tool_result" ? (e.isError ? [{ t: e.t, kind: "error", text: `${e.name}: ${e.text}` }] : [])
    : [{ t: e.t, kind: e.type, text: e.text }]).slice(-8);
  for (const a of agents) for (const l of a.live) if (l.sessionId && transcripts[l.sessionId]) l.activity = activityOf(transcripts[l.sessionId]);
  const lessonOf = (m: Memory) => ({ id: m.id, kind: m.kind, body: m.body });
  let alerts: Alert[] = [{
    id: "claude:s-claude-4:error-loop", agent: "claude", pid: 33120, sessionId: "s-claude-4", cwd: "~/work/harbor/indexer", project: "harbor",
    type: "error-loop", severity: "warn", summary: "3 failing tool calls in a row", detail: "Bash: bun tset indexer\n→ error: Script not found \"tset\"",
    at: iso(NOW - 8_000), count: 3, lessons: memories.filter((m) => m.tags.includes("lesson") && /bun test/.test(m.body)).slice(0, 1).map(lessonOf),
  }, {
    id: "claude:s-claude-3:correction", agent: "claude", pid: 31408, sessionId: "s-claude-3", cwd: "~/work/scratch", project: "",
    type: "correction", severity: "info", summary: "user corrected the agent", detail: "no, keep the radar square — don't stretch it", at: iso(NOW - 3 * MIN), count: 1, lessons: [],
  }];
  const output: Record<string, string> = { r2: "agy · headless · gemini-3.8-flash\r\n▸ image-generator 1-orbit.png\r\n\x1b[31m429 quota exhausted · resets 19h47m\x1b[0m\r\nexit 0\r\n" };
  const subs = new Set<(e: HifzEvent) => void>();
  const emit = (e: HifzEvent) => subs.forEach((s) => s(e));
  let seq = 400;
  let timers: ReturnType<typeof setInterval>[] = [];

  const byId = (id: string) => memories.find((m) => m.id === id);
  const chainOf = (m: Memory): MemoryRef[] => {
    const out: MemoryRef[] = [];
    for (let cur = m.supersedes ? byId(m.supersedes) : undefined; cur; cur = cur.supersedes ? byId(cur.supersedes) : undefined)
      out.push({ id: cur.id, status: cur.status, updated: cur.updated, body: cur.body });
    return out;
  };
  const notFound = (what: string) => Promise.reject(new Error(`${what} not found`));

  const write: Api["write"] = async (input) => {
    const project = input.project ?? "*";
    const prev = input.key ? memories.find((m) => m.project === project && m.key === input.key && m.status === "active") : undefined;
    if (prev) { prev.status = "superseded"; prev.updated = iso(Date.now()); }
    const t = iso(Date.now());
    const memory: Memory = {
      id: `m${seq++}`, project, area: input.area ?? "", kind: input.kind, key: input.key ?? "", status: "active",
      tags: typeof input.tags === "string" ? input.tags.split(",").map((s) => s.trim()).filter(Boolean) : input.tags ?? [],
      supersedes: prev?.id ?? null, links: input.links ?? [], source: input.source ?? { agent: "ui", via: "http" }, created: t, updated: t, body: input.body,
    };
    memories.push(memory);
    emit({ type: "memory.written", memory, superseded: prev?.id ?? null });
    return { id: memory.id, superseded: prev?.id ?? null, memory };
  };

  const score = (text: string, q: string) => {
    const terms = q.toLowerCase().split(/\W+/).filter((t) => t.length > 1);
    const t = text.toLowerCase();
    return terms.reduce((s, term) => s + (t.includes(term) ? 1 : 0), 0) / Math.max(terms.length, 1);
  };
  const search: Api["search"] = async ({ q, project, kind, limit = 20, docs = true }) => {
    await sleep(60);
    const mem: SearchHit[] = memories
      .filter((m) => m.status === "active" && (!project || m.project === project) && (!kind || m.kind === kind))
      .map((m) => ({ m, s: score(`${m.body} ${m.key} ${m.project}`, q) }))
      .filter((x) => x.s > 0).sort((a, b) => b.s - a.s || b.m.updated.localeCompare(a.m.updated)).slice(0, limit)
      .map(({ m, s }) => ({ type: "memory", id: m.id, score: s, project: m.project, area: m.area, kind: m.kind, key: m.key, body: m.body, updated: m.updated }));
    const ch: SearchHit[] = !docs ? [] : CHUNKS.map((c, i) => ({ c, i, s: score(`${c[3]} ${c[4]} ${c[2]}`, q) }))
      .filter((x) => x.s > 0 && (!project || x.c[0] === project)).sort((a, b) => b.s - a.s).slice(0, 8)
      .map(({ c, i, s }) => ({ type: "chunk", id: `c${4500 + i}`, score: s, project: c[0], area: c[1], path: c[2], line: 1 + i * 7, heading: c[3], snip: c[4] }));
    return [...mem, ...ch];
  };

  const api: Api = {
    mode: "mock",
    health: async () => ({ ok: true, version: "mock", uptimeMs: Date.now() - NOW, counts: { memories: memories.filter((m) => m.status === "active").length, chunks: 8112, docs: 412 } }),
    search,
    memories: async (f = {}) => memories.filter((m) => (!f.project || m.project === f.project) && (!f.kind || m.kind === f.kind) && m.status === (f.status ?? "active")).slice(0, f.limit ?? 5000),
    memory: async (id) => { const m = byId(id); return m ? { ...m, chain: chainOf(m) } : notFound(id); },
    write,
    close: async (id, status) => { const m = byId(id); if (!m) return notFound(id); m.status = status; m.updated = iso(Date.now()); emit({ type: "memory.closed", memory: m }); return m; },
    edit: async (id, patch) => { const m = byId(id); if (!m) return notFound(id); Object.assign(m, patch, { updated: iso(Date.now()) }); return m; },
    chunk: async (id): Promise<ChunkView> => {
      const i = Number(id.slice(1)) - 4500; const c = CHUNKS[i]; if (!c) return notFound(id);
      return { id, project: c[0], area: c[1], path: c[2], abs: `~/work/${c[0]}/${c[2]}`, heading: c[3], line: 1 + i * 7, rows: [{ id: 4500 + i, heading: c[3], line: 1 + i * 7, body: c[4] }], fileChunks: 6 };
    },
    projects: async (): Promise<Project[]> => MOCK_PROJECTS.map(([name, n]) => ({ name, root: `~/work/${name}`, discovered: true, docGlobs: ["**/*.md"], exclude: [], counts: { memories: n, docs: 40, chunks: 900 } })),
    graph: async (project) => {
      const ms = memories.filter((m) => !project || m.project === project).slice(-80);
      const ids = new Set(ms.map((m) => m.id));
      const nodes = ms.map((m) => ({ id: m.id, type: "memory" as const, label: m.body.slice(0, 40), project: m.project, kind: m.kind }));
      const edges = ms.filter((m) => m.supersedes && ids.has(m.supersedes)).map((m) => ({ from: m.id, to: m.supersedes!, type: "supersedes" as const }));
      ms.forEach((m, i) => { if (i % 7 === 3 && ms[i - 3]?.project === m.project) edges.push({ from: m.id, to: ms[i - 3].id, type: "link" as never }); });
      return { nodes, edges };
    },
    agents: async () => structuredClone(agents),
    sessions: async () => structuredClone(sessions),
    runs: async () => structuredClone(runs),
    async createRun(req) {
      const needs = req.mode === "auto" && delegation.autoRequiresApproval;
      const run: RunWithLaunch = { id: `r${seq++}`, req, status: needs ? "pending_approval" : "running", depth: 0, created: iso(Date.now()), started: needs ? undefined : iso(Date.now()), outputPath: "" };
      runs.push(run);
      if (req.headless && !needs) {
        output[run.id] = `${req.agent} · headless · mock run\r\n▸ ${req.prompt || "(no prompt)"}\r\n`;
        setTimeout(() => { run.status = "exited"; run.exitCode = 0; run.ended = iso(Date.now()); output[run.id] += "done (mock)\r\n"; emit({ type: "run.updated", run }); }, 2500);
      }
      emit({ type: "run.created", run });
      return structuredClone(run);
    },
    async runAction(id, action) {
      const run = runs.find((r) => r.id === id); if (!run) return notFound(id);
      run.status = action === "approve" ? "running" : action === "deny" ? "denied" : "stopped";
      if (action === "approve") run.approval = { by: "user", at: iso(Date.now()) };
      emit({ type: "run.updated", run });
      return structuredClone(run);
    },
    runLaunch: async () => { throw new Error("mock: no launch spec"); },
    runOutput: async (id, since = 0) => { const t = output[id] ?? ""; return { text: t.slice(since), offset: t.length, done: runs.find((r) => r.id === id)?.status !== "running" }; },
    async transcript(_agent, id, o = {}) {
      const evs = transcripts[id] ?? [];
      const live = agents.flatMap((a) => a.live).find((l) => l.sessionId === id);
      const page = o.since === undefined ? evs.slice(-(o.tail ?? 200)) : evs.slice(o.since);
      return { events: structuredClone(page), next: evs.length, title: live?.title ?? sessions.find((x) => x.id === id)?.title ?? "", live: live ? { pid: live.pid, state: live.state ?? null, runId: live.runId ?? null } : null };
    },
    async stopAgent(agent, pid) {
      const a = agents.find((x) => x.id === agent);
      const l = a?.live.find((x) => x.pid === pid);
      if (!a || !l) return notFound(`live ${agent} ${pid}`);
      a.live = a.live.filter((x) => x !== l);
      for (const al of alerts.filter((x) => x.pid === pid)) emit({ type: "alert.cleared", id: al.id });
      alerts = alerts.filter((x) => x.pid !== pid);
      setTimeout(() => emit({ type: "agent.updated", agents: structuredClone(agents) }), 300);
      return { ok: true, pid, runId: l.runId ?? null };
    },
    alerts: async () => structuredClone(alerts),
    async dismissAlert(id) { const had = alerts.some((a) => a.id === id); alerts = alerts.filter((a) => a.id !== id); if (had) emit({ type: "alert.cleared", id }); return { ok: had }; },
    lessons: async (): Promise<Lesson[]> => memories.filter((m) => m.status === "active" && m.kind === "feedback" && m.tags.includes("lesson"))
      .map((m) => ({ ...m, hits: alerts.filter((a) => a.lessons.some((x) => x.id === m.id)).length })),
    async reviewLessons() {
      setTimeout(() => {
        const item: InboxItem = { id: `i${seq++}`, created: iso(Date.now()), rationale: "Agent retried a mistyped command three times before the user stepped in.", confidence: 0.82,
          candidate: { kind: "feedback", body: "When a bun script is not found, check package.json scripts — not retry the same command, because the name was mistyped.", project: "harbor", tags: ["lesson"], source: { agent: "capture", via: "inbox" } },
          evidence: "error: Script not found \"tset\" (×3)", session: { agent: "claude", id: "s-claude-4", cwd: "~/work/harbor/indexer" } };
        inbox = [...inbox, item];
        emit({ type: "inbox.added", items: [item] });
      }, 1500);
      return { queued: 1 };
    },
    models: async () => structuredClone(models),
    setModel: async (task, choice) => { models = { ...models, tasks: { ...models.tasks, [task]: choice } }; return choice; },
    async ask({ q, project }, onEvent, signal) {
      const send = async (e: AskEvent, ms = 220) => { await sleep(ms); if (!signal?.aborted) onEvent(e); };
      const t0 = Date.now();
      const hits = (await search({ q, project, limit: 4 })).filter((h) => h.type === "memory").slice(0, 2);
      await send({ type: "status", text: `searching '${q}'` });
      await send({ type: "tool", name: "search", input: JSON.stringify({ q, project }) });
      const cite = hits.map((h) => h.id);
      if (!cite.length) cite.push("m203");
      await send({ type: "tool", name: "get", input: cite[0] });
      const first = byId(cite[0]);
      const answer = `${first ? first.body : "Nothing directly relevant."} [${cite[0]}]` +
        (cite[1] ? `\n\nRelated: ${byId(cite[1])?.body ?? ""} [${cite[1]}]` : "") + `\n\nThe release notes describe the signing step [c4502].`;
      for (const word of answer.match(/\S+\s*/g) ?? []) await send({ type: "delta", text: word }, 30);
      await send({ type: "citations", ids: [...cite, "c4502"] }, 0);
      await send({ type: "done", text: answer, ms: Date.now() - t0 }, 0);
    },
    inbox: async () => structuredClone(inbox),
    async acceptInbox(id, edits) {
      const item = inbox.find((i) => i.id === id); if (!item) return notFound(id);
      inbox = inbox.filter((i) => i.id !== id);
      const res = await write({ ...item.candidate, ...edits, source: { agent: "capture", via: "inbox", session: item.session.id } });
      emit({ type: "inbox.resolved", id, accepted: true });
      return res;
    },
    async rejectInbox(id) { inbox = inbox.filter((i) => i.id !== id); emit({ type: "inbox.resolved", id, accepted: false }); return { ok: true }; },
    delegation: async () => structuredClone(delegation),
    setDelegation: async (p) => (delegation = structuredClone(p)),
    subscribe(cb, onStatus) {
      subs.add(cb);
      onStatus?.(true);
      if (timers.length === 0) {
        let w = 0;
        timers = [
          setInterval(() => {
            for (const a of agents) for (const l of a.live) l.cpu = Math.max(0, l.agent === "claude" ? 8 + rand() * 22 : rand() * 1.5);
            const c = agents[0].live[0];
            if (c) {
              c.lastToolAt = iso(Date.now() - rand() * 30_000);
              if (rand() < 0.5) {
                const e = { ...LIVE_STEPS[w % LIVE_STEPS.length], t: iso(Date.now()) } as SessionEvent;
                w++;
                (transcripts["s-claude-3"] ??= []).push(e);
                c.activity = activityOf(transcripts["s-claude-3"]);
                if (e.type === "tool") c.lastTool = `${e.name}: ${e.input}`;
                c.state = e.type === "assistant" ? "waiting" : "working";
              }
            }
            emit({ type: "agent.updated", agents: structuredClone(agents) });
          }, 2500),
          setInterval(() => {
            const [kind, project, body] = LIVE_WRITES[w++ % LIVE_WRITES.length];
            const c = agents[0].live[0];
            if (c) { c.memCalls = (c.memCalls ?? 0) + 1; c.lastTool = "hifz_write"; }
            void write({ kind, project, body, source: { agent: "claude", via: "mcp", session: "s-claude-3" } }).then((r) => sessions[2].memWrites.push(r.id));
          }, 45_000),
        ];
      }
      return () => { subs.delete(cb); if (subs.size === 0) { timers.forEach(clearInterval); timers = []; } };
    },
  };
  return api;
}
