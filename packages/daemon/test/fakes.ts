import { isAbsolute, relative, sep } from "path";
// In-memory fakes of core / adapters / brains, shared by daemon, mcp and cli tests.
import { HifzError } from "@hifz/core";
import type {
  AgentAdapter, AskEvent, Brain, HifzConfig, HifzCore, InboxItem, InboxStore, LaunchSpec, Memory, PermissionModeInfo, ProcInfo,
  RunRequest, Scope, SearchHit, SessionSummary, Status, WriteInput, WriteResult,
} from "@hifz/core";
import type { BrainRegistry, ModelTask } from "../src/types.ts";

const now = () => new Date().toISOString().slice(0, 19) + "Z";

export function fakeConfig(home: string, over: Partial<HifzConfig["delegation"]> = {}): HifzConfig {
  return {
    home,
    discovery: { auto: false, roots: [], markers: [".git"] },
    projects: { demo: { path: "/tmp/hifz-demo" } },
    skipDirs: [],
    daemon: { port: 0 },
    models: { search: { provider: "fake", model: "m1" }, capture: { provider: "fake", model: "m1" }, embed: { provider: "fake", model: "e1" } },
    providers: [{ id: "fake", kind: "openai-compatible" }],
    delegation: { maxDepth: 2, defaultMode: "default", autoRequiresApproval: true, allow: [], ...over },
    capture: { enabled: true, minChars: 10 },
  };
}

export class FakeInbox implements InboxStore {
  items: InboxItem[] = [];
  n = 0;
  list() { return [...this.items]; }
  add(items: Omit<InboxItem, "id" | "created">[]) {
    const out = items.map((i) => ({ ...i, id: "i" + (++this.n).toString(36), created: now() }));
    this.items.push(...out);
    return out;
  }
  remove(id: string) {
    const i = this.items.findIndex((x) => x.id === id);
    return i < 0 ? null : this.items.splice(i, 1)[0];
  }
}

// projectRoot: a cwd under it maps to project "demo", first path segment = area
export function fakeCore(home: string, projectRoot = "/tmp/hifz-demo", delegation: Partial<HifzConfig["delegation"]> = {}): HifzCore & { mems: Map<string, Memory>; reindexed: unknown[] } {
  const mems = new Map<string, Memory>();
  let n = 0;
  const inbox = new FakeInbox();
  const reindexed: unknown[] = [];
  const scopeOf = (cwd: string): Scope => {
    const rel = relative(projectRoot, cwd);
    if (rel.startsWith("..") || isAbsolute(rel)) return { project: "", area: "" };
    return { project: "demo", area: rel.split(sep)[0] ?? "" };
  };
  const core: HifzCore & { mems: Map<string, Memory>; reindexed: unknown[] } = {
    mems, reindexed,
    config: fakeConfig(home, delegation),
    vault: { root: home + "/vault", read: (id) => mems.get(id) ?? null, all: () => [...mems.values()], save() {}, newId: () => "m" + (++n), changedSinceCommit: () => [], commitPending() {} },
    scopeOf,
    projects: () => [{ name: "demo", root: projectRoot, discovered: false, docGlobs: [], exclude: [], counts: { memories: mems.size, docs: 2, chunks: 5 } }],
    async search(q, o = {}) {
      const hits: SearchHit[] = [...mems.values()]
        .filter((m) => m.status === "active" && m.body.toLowerCase().includes(q.toLowerCase()) && (!o.project || m.project === o.project || m.project === "*"))
        .map((m) => ({ type: "memory", id: m.id, score: o.here?.project === m.project ? 2 : 1, project: m.project, area: m.area, kind: m.kind, key: m.key, body: m.body, updated: m.updated }));
      if (o.docs !== false && q.includes("doc")) hits.push({ type: "chunk", id: "c7", score: 0.5, project: "demo", area: "", path: "demo/README.md", line: 3, heading: "Intro", snip: "a «doc» snippet" });
      return hits.sort((a, b) => b.score - a.score).slice(0, o.limit ?? 8);
    },
    getMemory(id) {
      const m = mems.get(id);
      if (!m) return null;
      const chain = [...mems.values()].filter((x) => x.id === m.supersedes || x.supersedes === m.id).map((x) => ({ id: x.id, status: x.status, updated: x.updated, body: x.body }));
      return { ...m, chain };
    },
    getChunk(id, around = 0) {
      if (id !== "c7") return null;
      return { id, project: "demo", area: "", path: "demo/README.md", abs: projectRoot + "/README.md", heading: "Intro", line: 3, rows: [{ id: 7, heading: "Intro", line: 3, body: "chunk body " + around }], fileChunks: 1 };
    },
    listMemories(f = {}) {
      return [...mems.values()].filter((m) => (!f.project || m.project === f.project) && (!f.kind || m.kind === f.kind) && m.status === (f.status ?? "active")).slice(0, f.limit ?? 300);
    },
    write(input: WriteInput, here?: Scope): WriteResult {
      if (!input.body?.trim()) throw new HifzError("bad_input", "empty body");
      if (/sk-[A-Za-z0-9]{20}/.test(input.body)) throw new HifzError("secret", "refused: looks like a secret");
      const project = input.project ?? (input.kind === "preference" || input.kind === "feedback" ? "*" : here?.project || "*");
      const area = input.area ?? (project === here?.project ? here.area : "");
      const key = input.key ?? (input.kind === "status" ? `status${area ? "-" + area : ""}` : "");
      let superseded: string | null = null;
      if (key) for (const m of mems.values()) if (m.project === project && m.key === key && m.status === "active") { m.status = "superseded"; superseded = m.id; }
      const t = now();
      const memory: Memory = {
        id: "m" + (++n), project, area, kind: input.kind, key, status: "active",
        tags: typeof input.tags === "string" ? input.tags.split(",").filter(Boolean) : input.tags ?? [], supersedes: superseded,
        links: input.links ?? [], source: input.source ?? {}, created: t, updated: t, body: input.body.trim(),
      };
      mems.set(memory.id, memory);
      return { id: memory.id, superseded, memory };
    },
    close(id: string, status: Status) {
      const m = mems.get(id);
      if (!m) throw new HifzError("not_found", `${id} not found`);
      m.status = status;
      return m;
    },
    edit(id, patch) {
      const m = mems.get(id);
      if (!m) throw new HifzError("not_found", `${id} not found`);
      Object.assign(m, patch);
      return m;
    },
    brief: (s) => `HIFZ ${s.project || "(no project)"}${s.area ? "/" + s.area : ""} — ${[...mems.values()].filter((m) => m.status === "active").length} memories`,
    reindex(o = {}) { reindexed.push(o); return { seen: 1, changed: 0, removed: 0, memories: mems.size, embedded: 0, ms: 1 }; },
    embedPending: async () => 0,
    setEmbedder() {},
    graph: () => ({ nodes: [], edges: [] }),
    inbox,
    shutdown() {},
  };
  return core;
}

const MODES: PermissionModeInfo[] = [
  { mode: "default", label: "Ask", flags: [], requiresApproval: false },
  { mode: "plan", label: "Plan", flags: ["--plan"], requiresApproval: false },
  { mode: "accept-edits", label: "Accept edits", flags: ["--accept-edits"], requiresApproval: true },
  { mode: "auto", label: "Auto", flags: ["--yolo"], requiresApproval: true },
];

// harmless adapter: "launches" /bin/echo (or sh -c for exit-code tests is avoided; args only)
export function fakeAdapter(over: Partial<AgentAdapter> & { launched?: { req: RunRequest; env: Record<string, string> }[] } = {}): AgentAdapter & { launched: { req: RunRequest; env: Record<string, string> }[] } {
  const launched = over.launched ?? [];
  const sessions: SessionSummary[] = [
    { agent: "claude", id: "s1", cwd: "/tmp/hifz-demo", scope: { project: "demo", area: "" }, started: "2026-10-01T00:00:00Z", turns: 3, toolCalls: 2, memReads: 1, memWrites: [] },
    { agent: "claude", id: "s2", cwd: "/elsewhere", scope: { project: "", area: "" }, started: "2026-10-02T00:00:00Z", turns: 1, toolCalls: 0, memReads: 0, memWrites: [] },
  ];
  return {
    id: "claude", label: "Fake Claude", permissionModes: MODES,
    detect: async () => ({ installed: true, bin: "/bin/echo", version: "1.0", configPaths: [] }),
    wiring: async () => ({ mcp: true, rules: true, hooks: true, details: [] }),
    install: async (o) => [{ file: "/fake/settings.json", action: o.dryRun ? "modify" : "modify", summary: `add mcp ${o.mcpCommand.join(" ")}` }],
    uninstall: async () => [],
    matchProcess: (p: ProcInfo) => /(^|\/)fakeclaude( |$)/.test(p.args),
    liveInfo: async () => ({ sessionId: "s1", model: "fake-model" }),
    sessions: async () => sessions,
    transcript: async () => ({ events: [], nextByte: 0 }),
    launch(req: RunRequest, env: Record<string, string>): LaunchSpec {
      launched.push({ req, env });
      return { cmd: process.execPath, args: ["-e", "console.log(process.argv.slice(1).join(' '))", "ran:", req.prompt, "parent=" + env.HIFZ_RUN_PARENT], env: {}, cwd: req.cwd };
    },
    ...over,
    launched,
  } as AgentAdapter & { launched: { req: RunRequest; env: Record<string, string> }[] };
}

export function fakeBrain(id = "fake"): Brain {
  return {
    id, kind: "openai-compatible",
    info: async () => ({ id, kind: "openai-compatible", label: "Fake", available: true, models: [{ id: "m1", label: "M1", local: true }] }),
    complete: async () => "ok",
    async *ask(req, ctx): AsyncIterable<AskEvent> {
      yield { type: "status", text: `searching '${req.q}'` };
      const hits = await ctx.core.search(req.q, { project: req.project });
      yield { type: "delta", text: `answer for ${req.q} ` };
      const ids = hits.map((h) => h.id);
      yield { type: "delta", text: ids.map((i) => `[${i}]`).join("") };
      yield { type: "citations", ids };
      yield { type: "done", text: `answer for ${req.q} ${ids.map((i) => `[${i}]`).join("")}`, ms: 1 };
    },
  };
}

export function fakeBrains(brains: Brain[] = [fakeBrain()]): BrainRegistry & { choices: Record<ModelTask, { provider: string; model: string }> } {
  const choices: Record<ModelTask, { provider: string; model: string }> = {
    search: { provider: "fake", model: "m1" }, capture: { provider: "fake", model: "m1" }, embed: { provider: "fake", model: "e1" },
  };
  return {
    choices,
    list: () => brains,
    get: (id) => brains.find((b) => b.id === id),
    choice: (t) => choices[t],
    setChoice: (t, c) => { choices[t] = c; },
  };
}
