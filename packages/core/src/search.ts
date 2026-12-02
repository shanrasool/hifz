import type { Database } from "bun:sqlite";
import { relative, sep } from "path";
import { decodeVec, encodeVec } from "./db.ts";
import type { Embedder, Project, Scope, SearchHit, SearchOpts } from "./types.ts";
import { clip } from "./util.ts";

export const MAX_LIMIT = 50;
const RRF_K = 60;
const MEMORY_WEIGHT = 2;
const EMBED_BATCH = 32;

export function ftsQuery(q: string, op: "AND" | "OR") {
  const toks = (q.match(/[\p{L}\p{N}_]+/gu) || []).filter((t) => t.length > 1).slice(0, 12);
  return toks.map((t) => `"${t.replace(/"/g, "")}"*`).join(` ${op} `);
}

// display path of a chunk's doc: relative to its project root; git pseudo-docs as git:<project>[/<repo>]
export function displayPath(path: string, project: Project | undefined) {
  if (path.startsWith("git:")) {
    const repo = path.slice(4);
    if (!project) return path;
    const rel = relative(project.root, repo).split(sep).join("/");
    return `git:${project.name}${rel ? "/" + rel : ""}`;
  }
  return project ? relative(project.root, path).split(sep).join("/") : path;
}

type Hit = { hit: SearchHit; score: number; file?: string; dup?: string };

export interface SearchCtx {
  db: Database;
  project: (name: string) => Project | undefined;
  embedder: Embedder | null;
  vectors: VectorCache;
}

const boostFor = (here: Scope) => (p: string, a: string) =>
  (p === here.project ? (a && a === here.area ? 2.2 : 1.6) : 1) * (p === "*" ? 1.4 : 1);

function keywordHits(ctx: SearchCtx, q: string, opts: SearchOpts, limit: number): Hit[] {
  const { db } = ctx;
  const boost = boostFor(opts.here ?? { project: "", area: "" });
  const run = (op: "AND" | "OR") => {
    const fq = ftsQuery(q, op);
    if (!fq) return [];
    const hits: Hit[] = [];
    const pf = opts.project ? " AND m.project IN (?, '*')" : "";
    const af = opts.area ? " AND m.area = ?" : "";
    const kf = opts.kind ? " AND m.kind = ?" : "";
    const margs: any[] = [fq];
    if (opts.project) margs.push(opts.project);
    if (opts.area) margs.push(opts.area);
    if (opts.kind) margs.push(opts.kind);
    for (const r of db.query(`SELECT m.id,m.project,m.area,m.kind,m.key,m.body,m.updated,bm25(mem_fts,3,1,2) s FROM mem_fts JOIN memories m ON m.n=mem_fts.rowid
      WHERE mem_fts MATCH ? AND m.status='active'${pf}${af}${kf} ORDER BY s LIMIT ${Math.max(40, limit)}`).all(...margs) as any[])
      hits.push({ score: -r.s * 1.8 * boost(r.project, r.area),
        hit: { type: "memory", id: r.id, score: 0, project: r.project, area: r.area, kind: r.kind, key: r.key, body: r.body, updated: r.updated } });
    if (opts.docs !== false && !opts.kind) {
      const cargs: any[] = [fq];
      if (opts.project) cargs.push(opts.project);
      if (opts.area) cargs.push(opts.area);
      for (const r of db.query(`SELECT c.id,c.path,c.project,c.area,c.heading,c.line,snippet(chunks_fts,1,'«','»','…',18) snip,bm25(chunks_fts,4,1) s
        FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.rowid WHERE chunks_fts MATCH ?${opts.project ? " AND c.project=?" : ""}${opts.area ? " AND c.area=?" : ""}
        ORDER BY s LIMIT ${Math.max(60, limit * 3)}`).all(...cargs) as any[])
        hits.push(chunkHit(ctx, r, r.snip, -r.s * boost(r.project, r.area)));
    }
    return hits;
  };
  let hits = run("AND");
  if (hits.length < 3) { const seen = new Set(hits.map((h) => h.hit.id)); hits = hits.concat(run("OR").filter((h) => !seen.has(h.hit.id))); }
  return hits.sort((a, b) => b.score - a.score);
}

function chunkHit(ctx: SearchCtx, r: any, snip: string, score: number): Hit {
  const path = displayPath(r.path, ctx.project(r.project));
  return { score, file: r.path, dup: r.heading.split(" > ").pop() + snip,
    hit: { type: "chunk", id: "c" + r.id, score: 0, project: r.project, area: r.area, path, line: r.line, heading: r.heading, snip } };
}

// max 2 chunks per file; drop duplicate copies of the same section living in other files
function dedupe(hits: Hit[], limit: number): Hit[] {
  const perFile = new Map<string, number>(), dups = new Set<string>();
  return hits.filter((h) => {
    if (h.hit.type !== "chunk") return true;
    if (dups.has(h.dup!)) return false;
    dups.add(h.dup!);
    const n = (perFile.get(h.file!) ?? 0) + 1;
    perFile.set(h.file!, n);
    return n <= 2;
  }).slice(0, limit);
}

export async function search(ctx: SearchCtx, q: string, opts: SearchOpts = {}): Promise<SearchHit[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 8, MAX_LIMIT));
  const kw = keywordHits(ctx, q, opts, limit);
  let ranked = kw, digits = 2;
  if ((opts.mode ?? "hybrid") === "hybrid" && ctx.embedder && q.trim()) { // hybrid whenever an embedder is set
    const vec = await vectorHits(ctx, q, opts).catch(() => null); // embedder down → keyword only
    if (vec?.length) {
      // rank fusion drops score magnitudes, and with them the current-project boost: apply it again to the fused score.
      // Memories are the curated part, weighted over raw doc chunks: otherwise any chunk that shows up in both lists
      // outranks the best vector-only memory (1/61 + 1/90 > 1/61).
      const boost = boostFor(opts.here ?? { project: "", area: "" });
      ranked = rrf([kw, vec]).map((h) => ({ ...h, score: h.score * boost(h.hit.project, h.hit.area) * (h.hit.type === "memory" ? MEMORY_WEIGHT : 1) }))
        .sort((a, b) => b.score - a.score);
      digits = 4;
    }
  }
  return dedupe(ranked, limit).map((h) => ({ ...h.hit, score: +h.score.toFixed(digits) }));
}

// reciprocal rank fusion: score = Σ 1 / (k + rank)
export function rrf(lists: Hit[][], k = RRF_K): Hit[] {
  const by = new Map<string, Hit>();
  for (const list of lists) list.forEach((h, i) => {
    const prev = by.get(h.hit.id);
    const s = 1 / (k + i + 1);
    if (prev) prev.score += s;
    else by.set(h.hit.id, { ...h, score: s });
  });
  return [...by.values()].sort((a, b) => b.score - a.score);
}

async function vectorHits(ctx: SearchCtx, q: string, opts: SearchOpts): Promise<Hit[]> {
  const e = ctx.embedder!;
  const cache = ctx.vectors.get(ctx.db, e.id);
  if (!cache.length) return [];
  const [qv] = await e.embed([q], "query");
  if (!qv) return [];
  const qn = norm(qv);
  if (!qn) return [];
  const boost = boostFor(opts.here ?? { project: "", area: "" });
  const scored: { owner: string; cos: number }[] = [];
  for (const v of cache) if (v.vec.length === qv.length) scored.push({ owner: v.owner, cos: dot(qv, v.vec) / (qn * v.norm) });
  scored.sort((a, b) => b.cos - a.cos);
  const memQ = ctx.db.prepare("SELECT id,project,area,kind,key,body,updated,status FROM memories WHERE id=?");
  const chunkQ = ctx.db.prepare("SELECT id,path,project,area,heading,line,body FROM chunks WHERE id=?");
  const out: Hit[] = [];
  for (const { owner, cos } of scored) {
    if (out.length >= 60 || cos <= 0) break;
    if (owner[0] === "m") {
      const r = memQ.get(owner) as any;
      if (!r || r.status !== "active") continue;
      if (opts.project && r.project !== opts.project && r.project !== "*") continue;
      if ((opts.area && r.area !== opts.area) || (opts.kind && r.kind !== opts.kind)) continue;
      out.push({ score: cos * boost(r.project, r.area),
        hit: { type: "memory", id: r.id, score: 0, project: r.project, area: r.area, kind: r.kind, key: r.key, body: r.body, updated: r.updated } });
    } else {
      if (opts.docs === false || opts.kind) continue;
      const r = chunkQ.get(+owner.slice(1)) as any;
      if (!r || (opts.project && r.project !== opts.project) || (opts.area && r.area !== opts.area)) continue;
      out.push(chunkHit(ctx, r, clip(r.body, 200), cos * boost(r.project, r.area)));
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const norm = (a: Float32Array) => Math.sqrt(dot(a, a));

// in-memory Float32Array cache per embedder model, invalidated by bump() after any index mutation
export class VectorCache {
  private version = 0;
  private cache = new Map<string, { version: number; rows: { owner: string; vec: Float32Array; norm: number }[] }>();
  bump() { this.version++; }
  get(db: Database, model: string) {
    const c = this.cache.get(model);
    if (c && c.version === this.version) return c.rows;
    const rows = (db.query("SELECT owner, vec FROM vectors WHERE model=?").all(model) as { owner: string; vec: Uint8Array }[])
      .map((r) => { const vec = decodeVec(r.vec); return { owner: r.owner, vec, norm: norm(vec) || 1 }; });
    this.cache.set(model, { version: this.version, rows });
    return rows;
  }
}

// embed active memories (key + body) and chunks (heading + body) lacking a vector for embedder.id
export async function embedPending(db: Database, embedder: Embedder, onProgress?: (done: number, total: number) => void, cache?: VectorCache): Promise<number> {
  const model = embedder.id;
  const todo = [
    ...(db.query(`SELECT m.id owner, m.key || char(10) || m.body text FROM memories m WHERE m.status='active'
      AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.owner=m.id AND v.model=?)`).all(model) as { owner: string; text: string }[]),
    ...(db.query(`SELECT 'c' || c.id owner, c.heading || char(10) || c.body text FROM chunks c
      WHERE NOT EXISTS (SELECT 1 FROM vectors v WHERE v.owner='c' || c.id AND v.model=?)`).all(model) as { owner: string; text: string }[]),
  ];
  const ins = db.prepare("INSERT OR REPLACE INTO vectors(owner, model, dims, vec) VALUES(?,?,?,?)");
  let done = 0;
  onProgress?.(0, todo.length);
  for (let i = 0; i < todo.length; i += EMBED_BATCH) {
    const batch = todo.slice(i, i + EMBED_BATCH);
    const vecs = await embedder.embed(batch.map((b) => b.text.trim()), "document");
    if (vecs.length !== batch.length) throw new Error(`embedder ${model} returned ${vecs.length} vectors for ${batch.length} texts`);
    db.transaction(() => batch.forEach((b, j) => ins.run(b.owner, model, vecs[j].length, encodeVec(vecs[j]))))();
    done += batch.length;
    cache?.bump();
    onProgress?.(done, todo.length);
  }
  return done;
}
