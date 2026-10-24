import { join } from "path";
import { brief } from "./brief.ts";
import { type MemRow, openDb, rowToMemory, setMeta, upsertMemories } from "./db.ts";
import { indexDocs, syncVault, vaultHead } from "./indexer.ts";
import { Projects } from "./scope.ts";
import { displayPath, embedPending, search, VectorCache } from "./search.ts";
import {
  GLOBAL_PROJECT, HifzError, KINDS, STATUSES,
  type ChunkView, type Embedder, type GraphEdge, type GraphNode, type HifzConfig, type HifzCore, type InboxStore,
  type Memory, type MemoryRef, type Project, type Scope, type Status, type VaultOp, type VaultStore, type WriteInput, type WriteResult,
} from "./types.ts";
import { clip, normTags, now, slugKey } from "./util.ts";

export interface CoreDeps {
  config: HifzConfig;
  vault: VaultStore;
  inbox: InboxStore;
  checkSecret: (t: string) => string | null; // returns a reason when the text looks like a secret
  dbPath?: string; // default $home/index.db; ":memory:" for tests
}

// HifzCore plus the index-side extras the daemon needs
export interface Core extends HifzCore {
  registerCwd(cwd: string): Project | null;
}

const PROJECT_RE = /^[a-z0-9][a-z0-9._-]*$/;

export function createCore(deps: CoreDeps): Core {
  const { config, vault, inbox, checkSecret } = deps;
  const db = openDb(deps.dbPath ?? join(config.home, "index.db"));
  const projects = new Projects(config, db);
  const vectors = new VectorCache();
  let embedder: Embedder | null = null;
  syncVault(db, vault);

  const memRow = db.prepare("SELECT * FROM memories WHERE id=?");
  const mem = (id: string) => { const r = memRow.get(id) as MemRow | null; return r ? rowToMemory(r) : null; };
  const mustMem = (id: string) => {
    const m = mem(id) ?? vault.read(id);
    if (!m) throw new HifzError("not_found", `${id} not found`);
    return m;
  };
  const refuseSecret = (...texts: string[]) => {
    const why = checkSecret(texts.join("\n"));
    if (why) throw new HifzError("secret", `refused: looks like a secret (${why})`);
  };
  // write files + commit, then mirror; keep vault_head in step so the next sync is a no-op
  const persist = (ms: Memory[], op: VaultOp) => {
    vault.save(ms, op);
    db.transaction(() => { upsertMemories(db, ms); setMeta(db, "vault_head", vaultHead(vault)); })();
    vectors.bump();
  };

  const core: Core = {
    config,
    vault,
    inbox,

    scopeOf: (cwd) => projects.scopeOf(cwd),
    registerCwd: (cwd) => projects.registerCwd(cwd),

    projects() {
      const mc = new Map((db.query("SELECT project, count(*) n FROM memories WHERE status='active' GROUP BY 1").all() as any[]).map((r) => [r.project, r.n]));
      const dc = new Map((db.query("SELECT project, count(*) n FROM docs GROUP BY 1").all() as any[]).map((r) => [r.project, r.n]));
      const cc = new Map((db.query("SELECT project, count(*) n FROM chunks GROUP BY 1").all() as any[]).map((r) => [r.project, r.n]));
      return projects.all().map((p) => ({ ...p, counts: { memories: mc.get(p.name) ?? 0, docs: dc.get(p.name) ?? 0, chunks: cc.get(p.name) ?? 0 } }));
    },

    search: (q, opts) => search({ db, project: (n) => projects.get(n), embedder, vectors }, q, opts),

    getMemory(id) {
      const m = mem(id);
      if (!m) return null;
      const chain: Memory[] = [m];
      const seen = new Set([m.id]);
      for (let cur = m; cur.supersedes && !seen.has(cur.supersedes);) { // back to the root
        const prev = mem(cur.supersedes);
        if (!prev) break;
        seen.add(prev.id); chain.unshift(prev); cur = prev;
      }
      const next = db.prepare("SELECT * FROM memories WHERE supersedes=? ORDER BY created DESC, updated DESC LIMIT 1");
      for (let cur = m; ;) { // forward to the newest
        const r = next.get(cur.id) as MemRow | null;
        if (!r || seen.has(r.id)) break;
        cur = rowToMemory(r); seen.add(cur.id); chain.push(cur);
      }
      const ref = (x: Memory): MemoryRef => ({ id: x.id, status: x.status, updated: x.updated, body: x.body });
      return { ...m, chain: chain.map(ref) };
    },

    getChunk(id, around = 0) {
      const n = parseInt(id.replace(/^c/, ""));
      if (!/^c?\d+$/.test(id)) return null;
      const r = db.query("SELECT * FROM chunks WHERE id=?").get(n) as any;
      if (!r) return null;
      const a = Math.max(0, Math.min(3, Math.floor(around)));
      const rows = db.query("SELECT id,heading,line,body FROM chunks WHERE path=? AND id BETWEEN ? AND ? ORDER BY id").all(r.path, n - a, n + a) as any[];
      const fileChunks = (db.query("SELECT count(*) n FROM chunks WHERE path=?").get(r.path) as any).n;
      const p = projects.get(r.project);
      const view: ChunkView = { id: "c" + n, project: r.project, area: r.area, path: displayPath(r.path, p),
        abs: r.path.startsWith("git:") ? r.path.slice(4) : r.path, heading: r.heading, line: r.line, rows, fileChunks };
      return view;
    },

    listMemories(f = {}) {
      const where = ["status=?"], args: any[] = [f.status ?? "active"];
      if (f.project) { where.push("project=?"); args.push(f.project); }
      if (f.kind) { where.push("kind=?"); args.push(f.kind); }
      const limit = Math.max(1, Math.min(f.limit ?? 200, 5000));
      return (db.query(`SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY updated DESC, length(id) DESC, id DESC LIMIT ${limit}`).all(...args) as MemRow[]).map(rowToMemory);
    },

    write(a: WriteInput, here: Scope = { project: "", area: "" }): WriteResult {
      if (!KINDS.includes(a.kind)) throw new HifzError("bad_input", `bad kind; use ${KINDS.join("|")}`);
      if (!a.body?.trim()) throw new HifzError("bad_input", "empty body");
      const tags = normTags(a.tags), links = (a.links ?? []).map(String).filter(Boolean);
      refuseSecret(a.body, a.key ?? "", tags.join(" "), links.join(" "));
      const project = a.project || (a.kind === "preference" || a.kind === "feedback" ? GLOBAL_PROJECT : here.project || GLOBAL_PROJECT);
      if (project !== GLOBAL_PROJECT && !PROJECT_RE.test(project)) throw new HifzError("bad_input", `bad project name: ${project}`);
      const area = a.area ?? (project === here.project ? here.area : "");
      const key = (a.key && slugKey(a.key)) || (a.kind === "status" ? `status${area ? "-" + slugKey(area) : ""}` : "");
      const t = now();
      let superseded: Memory[] = [];
      if (key) superseded = (db.query("SELECT * FROM memories WHERE project=? AND key=? AND status='active' ORDER BY created DESC, length(id) DESC, id DESC")
        .all(project, key) as MemRow[]).map((r) => ({ ...rowToMemory(r), status: "superseded" as Status, updated: t }));
      const memory: Memory = {
        id: vault.newId(), project, area, kind: a.kind, key, status: "active", tags,
        supersedes: superseded[0]?.id ?? null, links, source: a.source ?? {}, created: t, updated: t, body: a.body.trim(),
      };
      persist([...superseded, memory], superseded.length ? "supersede" : "write");
      return { id: memory.id, superseded: memory.supersedes, memory };
    },

    close(id, status) {
      if (!STATUSES.includes(status)) throw new HifzError("bad_input", `status: ${STATUSES.join("|")}`);
      const m = { ...mustMem(id), status, updated: now() };
      persist([m], "close");
      return m;
    },

    edit(id, patch) {
      const m = { ...mustMem(id) };
      if (patch.body !== undefined) {
        if (!patch.body.trim()) throw new HifzError("bad_input", "empty body");
        m.body = patch.body.trim();
      }
      if (patch.tags !== undefined) m.tags = normTags(patch.tags);
      if (patch.links !== undefined) m.links = patch.links.map(String).filter(Boolean);
      if (patch.area !== undefined) m.area = patch.area;
      refuseSecret(m.body, m.tags.join(" "), m.links.join(" "));
      m.updated = now();
      persist([m], "edit");
      return m;
    },

    brief: (scope) => brief(db, scope),

    reindex(opts = {}) {
      const t0 = performance.now();
      if (opts.project && opts.project !== GLOBAL_PROJECT && !projects.get(opts.project)) projects.refresh();
      if (!opts.project) projects.refresh();
      const docs = opts.project === GLOBAL_PROJECT ? { seen: 0, changed: 0, removed: 0 } : indexDocs(db, config, projects, opts.project, !!opts.full);
      const v = syncVault(db, vault, !!opts.full && !opts.project);
      vectors.bump();
      return { ...docs, memories: v.memories, embedded: 0, ms: Math.round(performance.now() - t0) };
    },

    async embedPending(e, onProgress) { return embedPending(db, e, onProgress, vectors); },
    setEmbedder(e) { embedder = e; },

    graph(project) {
      const rows = (db.query(`SELECT * FROM memories WHERE status!='deleted'${project ? " AND project=?" : ""} ORDER BY created, length(id), id`)
        .all(...(project ? [project] : [])) as MemRow[]).map(rowToMemory);
      const nodes = new Map<string, GraphNode>(), edges: GraphEdge[] = [];
      const label = (m: Memory) => (m.key ? `${m.kind}:${m.key}` : `${m.kind}: ${clip(m.body, 50)}`);
      const memNode = (m: Memory) => nodes.set(m.id, { id: m.id, type: "memory", label: label(m), project: m.project, kind: m.kind });
      rows.forEach(memNode);
      const edgeKeys = new Set<string>();
      const edge = (from: string, to: string, type: GraphEdge["type"]) => {
        const k = `${from}|${to}|${type}`;
        if (!edgeKeys.has(k)) { edgeKeys.add(k); edges.push({ from, to, type }); }
      };
      const ensureMem = (id: string) => { if (nodes.has(id)) return true; const m = mem(id); if (m && m.status !== "deleted") memNode(m); return !!m; };
      for (const m of rows) {
        if (m.supersedes && ensureMem(m.supersedes)) edge(m.id, m.supersedes, "supersedes");
        for (const l of m.links) {
          if (/^m[0-9a-z]{1,12}$/.test(l)) { if (ensureMem(l)) edge(m.id, l, "link"); continue; }
          const t = /^(file|commit|session):(.+)$/.exec(l);
          if (!t) continue; // url: links aren't graph nodes
          const type = t[1] as "file" | "commit" | "session";
          if (!nodes.has(l)) nodes.set(l, { id: l, type, label: type === "commit" ? t[2].slice(0, 7) : t[2], project: m.project });
          edge(m.id, l, "link");
        }
      }
      // consecutive memories sharing project+key that aren't already joined by supersedes
      const byKey = new Map<string, Memory[]>();
      for (const m of rows) if (m.key) { const k = m.project + "\0" + m.key; byKey.set(k, [...(byKey.get(k) ?? []), m]); }
      for (const g of byKey.values()) for (let i = 1; i < g.length; i++) {
        const [a, b] = [g[i - 1], g[i]];
        if (b.supersedes !== a.id && a.supersedes !== b.id) edge(b.id, a.id, "same-key");
      }
      return { nodes: [...nodes.values()], edges };
    },

    shutdown() { db.close(); },
  };
  return core;
}
