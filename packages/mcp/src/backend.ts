// One interface over "daemon via HTTP" and "in-process core" (daemon-down fallback). Used by mcp and cli.
import { homedir } from "os";
import { join } from "path";
import { HifzError } from "@hifz/core";
import type { ChunkView, HifzCore, InboxItem, Kind, Memory, MemoryRef, ReindexResult, Scope, SearchHit, Status, WriteInput, WriteResult } from "@hifz/core";
import { HifzClient, type SearchQuery } from "@hifz/daemon";

export type OpenCore = () => HifzCore | Promise<HifzCore>;

export interface Backend {
  readonly kind: "daemon" | "core";
  readonly client?: HifzClient;
  readonly core?: HifzCore;
  scope(cwd: string, o?: { register?: boolean }): Promise<Scope>;
  search(q: string, o: SearchQuery): Promise<SearchHit[]>;
  memory(id: string): Promise<Memory & { chain: MemoryRef[] }>;
  chunk(id: string, around?: number): Promise<ChunkView>;
  memories(f: { project?: string; kind?: Kind; status?: Status; limit?: number }): Promise<Memory[]>;
  write(input: WriteInput, cwd?: string): Promise<WriteResult>;
  close(id: string, status: Status): Promise<Memory>;
  brief(s: { cwd?: string; project?: string; area?: string }): Promise<{ text: string; scope: Scope }>;
  reindex(o: { project?: string; full?: boolean; cwd?: string }): Promise<ReindexResult>;
  inbox(): Promise<InboxItem[]>;
  acceptInbox(id: string, edits?: Partial<WriteInput>): Promise<WriteResult>;
  rejectInbox(id: string): Promise<{ ok: boolean }>;
}

export const hifzHome = (env: Record<string, string | undefined> = process.env) => env.HIFZ_HOME || join(homedir(), ".hifz");

export function daemonBackend(c: HifzClient): Backend {
  return {
    kind: "daemon", client: c,
    scope: (cwd, o) => c.scope(cwd, o),
    search: (q, o) => c.search(q, o),
    memory: (id) => c.memory(id),
    chunk: (id, around) => c.chunk(id, around),
    memories: (f) => c.memories(f),
    write: (input, cwd) => c.write({ ...input, ...(cwd ? { cwd } : {}) }),
    close: (id, s) => c.close(id, s),
    brief: async (s) => {
      const r = await c.brief(s);
      return { text: r.text, scope: r.scope ?? { project: s.project ?? "", area: s.area ?? "" } };
    },
    reindex: (o) => c.reindex(o),
    inbox: () => c.inbox(),
    acceptInbox: (id, e) => c.acceptInbox(id, e),
    rejectInbox: (id) => c.rejectInbox(id),
  };
}

const must = <T>(v: T | null, what: string): T => { if (v == null) throw new HifzError("not_found", `${what} not found`); return v; };

export function coreBackend(core: HifzCore): Backend {
  const lookup = (cwd: string): Scope => { try { return core.scopeOf(cwd); } catch { return { project: "", area: "" }; } };
  // same as the daemon: an unknown repo becomes a project (the daemon indexes it when it next starts)
  const scopeOf = (cwd: string, register = true): Scope => {
    const s = lookup(cwd);
    if (s.project || !register || !core.config.discovery.auto) return s;
    try { return core.registerCwd?.(cwd) ? lookup(cwd) : s; } catch { return s; }
  };
  return {
    kind: "core", core,
    scope: async (cwd, o) => scopeOf(cwd, o?.register !== false),
    search: (q, { cwd, ...o }) => core.search(q, { ...o, ...(cwd ? { here: scopeOf(cwd) } : {}) }),
    memory: async (id) => must(core.getMemory(id), `memory ${id}`),
    chunk: async (id, around) => must(core.getChunk(id, around), `chunk ${id}`),
    memories: async (f) => core.listMemories(f),
    write: async (input, cwd) => core.write(input, cwd ? scopeOf(cwd) : undefined),
    close: async (id, s) => core.close(id, s),
    brief: async (s) => {
      const scope = s.cwd ? scopeOf(s.cwd) : { project: s.project ?? "", area: s.area ?? "" };
      return { text: core.brief(scope), scope };
    },
    reindex: async ({ cwd, ...o }) => {
      const project = o.project || (cwd ? scopeOf(cwd).project : undefined);
      if (cwd && !project) return { seen: 0, changed: 0, removed: 0, memories: 0, embedded: 0, ms: 0 };
      return core.reindex({ ...(project ? { project } : {}), ...(o.full ? { full: true } : {}) });
    },
    inbox: async () => core.inbox.list(),
    acceptInbox: async (id, edits) => {
      const item = must(core.inbox.list().find((i) => i.id === id) ?? null, `inbox item ${id}`);
      const source = { agent: item.session.agent, session: item.session.id, ...(item.candidate.source ?? {}), via: "inbox" };
      const r = core.write({ ...item.candidate, ...(edits ?? {}), source }, scopeOf(item.session.cwd));
      core.inbox.remove(id);
      return r;
    },
    rejectInbox: async (id) => { must(core.inbox.remove(id), `inbox item ${id}`); return { ok: true }; },
  };
}

// starts a daemon (detached) and resolves with a client once it answers, or null if it didn't come up
export type SpawnDaemon = () => Promise<HifzClient | null>;

// daemon if it answers, else start one (spawnDaemon), else the injected core factory, else a clear error
export async function connectBackend(o: { home: string; openCore?: OpenCore; spawnDaemon?: SpawnDaemon }): Promise<Backend> {
  let c = await HifzClient.connect(o.home);
  if (!c && o.spawnDaemon) { try { c = await o.spawnDaemon(); } catch { c = null; } }
  if (c) return daemonBackend(c);
  if (o.openCore) return coreBackend(await o.openCore());
  throw new HifzError("unavailable", "hifz daemon not running (start it: hifz daemon start)");
}

export const needDaemon = (b: Backend, what: string): HifzClient => {
  if (!b.client) throw new HifzError("unavailable", `${what} needs the hifz daemon (start it: hifz daemon start)`);
  return b.client;
};
