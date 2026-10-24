import { Database } from "bun:sqlite";
import { mkdirSync } from "fs";
import { dirname } from "path";
import type { Memory } from "./types.ts";

// $HIFZ_HOME/index.db — a rebuildable cache of project docs + the vault.
export function openDb(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec(`
PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS projects(root TEXT PRIMARY KEY, name TEXT NOT NULL, registered TEXT);
CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, project TEXT, area TEXT, mtime REAL, size INT, hash TEXT);
CREATE INDEX IF NOT EXISTS docs_project ON docs(project);
CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT, project TEXT, area TEXT, heading TEXT, line INT, body TEXT);
CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(heading, body, path UNINDEXED, content='chunks', content_rowid='id', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN INSERT INTO chunks_fts(rowid,heading,body,path) VALUES(new.id,new.heading,new.body,new.path); END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts,rowid,heading,body,path) VALUES('delete',old.id,old.heading,old.body,old.path);
  DELETE FROM vectors WHERE owner='c'||old.id; END;
CREATE TABLE IF NOT EXISTS memories(n INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, project TEXT, area TEXT, kind TEXT, key TEXT, body TEXT,
  tags TEXT, status TEXT, supersedes TEXT, links TEXT, source TEXT, created TEXT, updated TEXT, hash TEXT);
CREATE INDEX IF NOT EXISTS mem_lookup ON memories(project, key, status);
CREATE INDEX IF NOT EXISTS mem_supersedes ON memories(supersedes);
CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(key, body, tags, content='memories', content_rowid='n', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS mem_ai AFTER INSERT ON memories BEGIN INSERT INTO mem_fts(rowid,key,body,tags) VALUES(new.n,new.key,new.body,new.tags); END;
CREATE TRIGGER IF NOT EXISTS mem_ad AFTER DELETE ON memories BEGIN
  INSERT INTO mem_fts(mem_fts,rowid,key,body,tags) VALUES('delete',old.n,old.key,old.body,old.tags);
  DELETE FROM vectors WHERE owner=old.id; END;
CREATE TRIGGER IF NOT EXISTS mem_au AFTER UPDATE OF key,body,tags ON memories BEGIN
  INSERT INTO mem_fts(mem_fts,rowid,key,body,tags) VALUES('delete',old.n,old.key,old.body,old.tags);
  INSERT INTO mem_fts(rowid,key,body,tags) VALUES(new.n,new.key,new.body,new.tags); END;
CREATE TRIGGER IF NOT EXISTS mem_vec_au AFTER UPDATE OF key,body ON memories WHEN old.key IS NOT new.key OR old.body IS NOT new.body
  BEGIN DELETE FROM vectors WHERE owner=new.id; END;
CREATE TABLE IF NOT EXISTS vectors(owner TEXT, model TEXT, dims INT, vec BLOB, PRIMARY KEY(owner, model));
`);
  return db;
}

export const getMeta = (db: Database, k: string) => (db.query("SELECT v FROM meta WHERE k=?").get(k) as { v: string } | null)?.v ?? null;
export const setMeta = (db: Database, k: string, v: string) => db.run("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)", [k, v]);

// ---------- memory mirror rows ----------
export interface MemRow {
  n: number; id: string; project: string; area: string; kind: string; key: string; body: string; tags: string;
  status: string; supersedes: string | null; links: string; source: string; created: string; updated: string; hash: string;
}

export const memHash = (m: Memory) => Bun.hash(JSON.stringify(m)).toString(36);

export function rowToMemory(r: MemRow): Memory {
  return {
    id: r.id, project: r.project, area: r.area, kind: r.kind as Memory["kind"], key: r.key, status: r.status as Memory["status"],
    tags: JSON.parse(r.tags || "[]"), supersedes: r.supersedes, links: JSON.parse(r.links || "[]"), source: JSON.parse(r.source || "{}"),
    created: r.created, updated: r.updated, body: r.body,
  };
}

// upsert by id; UPDATE (not delete+insert) keeps vectors when only status/links change
export function upsertMemories(db: Database, ms: Memory[]) {
  const sel = db.prepare("SELECT hash FROM memories WHERE id=?");
  const ins = db.prepare(`INSERT INTO memories(id,project,area,kind,key,body,tags,status,supersedes,links,source,created,updated,hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const up = db.prepare(`UPDATE memories SET project=?,area=?,kind=?,key=?,body=?,tags=?,status=?,supersedes=?,links=?,source=?,created=?,updated=?,hash=? WHERE id=?`);
  let changed = 0;
  for (const m of ms) {
    const h = memHash(m);
    const prev = sel.get(m.id) as { hash: string } | null;
    if (prev?.hash === h) continue;
    const vals = [m.project, m.area, m.kind, m.key, m.body, JSON.stringify(m.tags), m.status, m.supersedes,
      JSON.stringify(m.links), JSON.stringify(m.source ?? {}), m.created, m.updated, h] as const;
    if (prev) up.run(...vals, m.id); else ins.run(m.id, ...vals);
    changed++;
  }
  return changed;
}

// ---------- vectors: Float32 little-endian blobs ----------
export function encodeVec(v: Float32Array): Uint8Array {
  const out = new Uint8Array(v.length * 4), dv = new DataView(out.buffer);
  for (let i = 0; i < v.length; i++) dv.setFloat32(i * 4, v[i], true);
  return out;
}
export function decodeVec(b: Uint8Array): Float32Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), out = new Float32Array(b.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}
