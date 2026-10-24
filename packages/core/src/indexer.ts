import type { Database } from "bun:sqlite";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join, relative, sep } from "path";
import { getMeta, setMeta, upsertMemories } from "./db.ts";
import { within, type Projects } from "./scope.ts";
import type { HifzConfig, Project, VaultStore } from "./types.ts";

const SECRET = /(^\.env|\.pem$|\.key$|keypair|secret|credential)/i;
export const MAX_FILE = 400_000;
export const MAX_CHUNK = 1800;

const globCache = new Map<string, Bun.Glob>();
const glob = (p: string) => { let g = globCache.get(p); if (!g) globCache.set(p, (g = new Bun.Glob(p))); return g; };
// doc globs match case-insensitively on the extension (legacy DOC_EXT was /\.(md|mdx)$/i)
const matchAny = (pats: string[], rel: string) => {
  const low = rel.replace(/\.[^./]+$/, (e) => e.toLowerCase());
  return pats.some((p) => glob(p).match(rel) || (low !== rel && glob(p).match(low)));
};

// md/mdx files under a project, skipping skipDirs, hidden dirs (except .scratch), excludes, secret-looking names,
// and nested roots of other projects (they are indexed under their own name)
export function* walk(project: Project, skipDirs: Set<string>, otherRoots: string[] = [], dir = project.root): Generator<string> {
  let ents;
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith(".") && e.name !== ".scratch" && e.isDirectory()) continue;
    const full = join(dir, e.name), rel = relative(project.root, full).split(sep).join("/");
    if (e.isDirectory()) {
      if (skipDirs.has(e.name) || otherRoots.includes(full) || matchAny(project.exclude, rel)) continue;
      yield* walk(project, skipDirs, otherRoots, full);
    } else if (e.isFile() && !SECRET.test(e.name) && matchAny(project.docGlobs, rel) && !matchAny(project.exclude, rel)) yield full;
  }
}

export function chunkMd(text: string): { heading: string; line: number; body: string }[] {
  const lines = text.split("\n");
  const out: { heading: string; line: number; body: string }[] = [];
  const stack: string[] = [];
  let buf: string[] = [], start = 1, inFence = false;
  const flush = () => {
    const body = buf.join("\n").trim();
    if (body) {
      const heading = stack.filter(Boolean).join(" > ");
      if (body.length <= MAX_CHUNK) out.push({ heading, line: start, body });
      else { // split oversized section on blank lines
        let acc = "", accLine = start, ln = start;
        for (const para of body.split(/\n\s*\n/)) {
          if (acc && acc.length + para.length > MAX_CHUNK) { out.push({ heading, line: accLine, body: acc }); acc = ""; accLine = ln; }
          acc += (acc ? "\n\n" : "") + para.slice(0, MAX_CHUNK * 2);
          ln += para.split("\n").length + 1;
        }
        if (acc) out.push({ heading, line: accLine, body: acc });
      }
    }
    buf = [];
  };
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    const m = !inFence && /^(#{1,4})\s+(.*)/.exec(l);
    if (m) {
      flush();
      const lvl = m[1].length;
      stack.length = lvl - 1;
      stack[lvl - 1] = m[2].trim().slice(0, 80);
      start = i + 1;
      buf.push(l);
    } else buf.push(l);
  });
  flush();
  return out;
}

// project root + direct children that are git repos
export function gitRepos(root: string, skipDirs: Set<string>): string[] {
  const out: string[] = [];
  if (existsSync(join(root, ".git"))) out.push(root);
  try {
    for (const e of readdirSync(root, { withFileTypes: true }))
      if (e.isDirectory() && !skipDirs.has(e.name) && existsSync(join(root, e.name, ".git"))) out.push(join(root, e.name));
  } catch {}
  return out;
}

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout : "";
};

const areaOf = (root: string, path: string) => {
  const parts = relative(root, path).split(sep);
  if (parts.length < 2 || !parts[0]) return "";
  try { return statSync(join(root, parts[0])).isDirectory() ? parts[0] : ""; } catch { return ""; }
};

export interface DocStats { seen: number; changed: number; removed: number }

export function indexDocs(db: Database, config: HifzConfig, projects: Projects, only?: string, full = false): DocStats {
  let changed = 0, seen = 0, removed = 0;
  const skip = new Set(config.skipDirs);
  const insChunk = db.prepare("INSERT INTO chunks(path,project,area,heading,line,body) VALUES(?,?,?,?,?,?)");
  const delChunks = db.prepare("DELETE FROM chunks WHERE path=?");
  const delDoc = db.prepare("DELETE FROM docs WHERE path=?");
  const upDoc = db.prepare("INSERT OR REPLACE INTO docs(path,project,area,mtime,size,hash) VALUES(?,?,?,?,?,?)");
  const prevDoc = db.prepare("SELECT mtime,size,hash,project FROM docs WHERE path=?");
  const drop = (path: string) => { delChunks.run(path); delDoc.run(path); removed++; };

  const indexFile = (path: string, project: string, area: string, content: string, mtime: number, size: number) => {
    const hash = createHash("sha1").update(content).digest("hex");
    const prev = prevDoc.get(path) as any;
    if (prev?.hash === hash && prev.project === project) { db.run("UPDATE docs SET mtime=?, size=? WHERE path=?", [mtime, size, path]); return false; }
    delChunks.run(path);
    for (const c of chunkMd(content)) insChunk.run(path, project, area, c.heading, c.line, c.body);
    upDoc.run(path, project, area, mtime, size, hash);
    return true;
  };

  const all = projects.all();
  db.transaction(() => {
    if (full) for (const r of db.query("SELECT path FROM docs" + (only ? " WHERE project=?" : "")).all(...(only ? [only] : [])) as any[]) { delChunks.run(r.path); delDoc.run(r.path); }
    for (const p of all) {
      if (only && p.name !== only) continue;
      const others = all.filter((o) => o !== p && o.root !== p.root && within(o.root, p.root)).map((o) => o.root);
      const live = new Set<string>();
      for (const f of walk(p, skip, others)) {
        seen++; live.add(f);
        const st = statSync(f);
        if (st.size > MAX_FILE) continue;
        const prev = prevDoc.get(f) as any;
        if (prev && prev.project === p.name && prev.mtime === st.mtimeMs && prev.size === st.size) continue;
        if (indexFile(f, p.name, areaOf(p.root, f), readFileSync(f, "utf8"), st.mtimeMs, st.size)) changed++;
      }
      // git log per repo, as pseudo-doc "git:<repo>"
      for (const repo of gitRepos(p.root, skip)) {
        if (others.includes(repo)) continue;
        const head = git(repo, "rev-parse", "HEAD").trim();
        if (!head) continue;
        const key = "git:" + repo; live.add(key);
        const prev = prevDoc.get(key) as any;
        if (prev?.hash === head && prev.project === p.name) continue;
        const log = git(repo, "log", "-60", "--date=short", "--format=%ad %h %s");
        delChunks.run(key);
        const rel = relative(p.root, repo).split(sep).join("/");
        const area = rel && !rel.includes("/") ? rel : "";
        const lines = log.trim().split("\n");
        for (let i = 0; i < lines.length; i += 20)
          insChunk.run(key, p.name, area, `git log ${p.name}${rel ? "/" + rel : ""}`, i + 1, lines.slice(i, i + 20).join("\n"));
        upDoc.run(key, p.name, area, Date.now(), 0, head);
        changed++;
      }
      for (const r of db.query("SELECT path FROM docs WHERE project=?").all(p.name) as any[]) if (!live.has(r.path)) drop(r.path);
    }
    // projects that disappeared from config/discovery
    if (!only) {
      const names = new Set(all.map((p) => p.name));
      for (const r of db.query("SELECT path, project FROM docs").all() as any[]) if (!names.has(r.project)) drop(r.path);
    }
  })();
  return { seen, changed, removed };
}

// ---------- vault mirror ----------
export function vaultHead(vault: VaultStore): string {
  return existsSync(join(vault.root, ".git")) ? git(vault.root, "rev-parse", "HEAD").trim() : "";
}

// Commit hand edits, then re-mirror when the vault HEAD moved (always when the vault has no git HEAD, e.g. fakes).
export function syncVault(db: Database, vault: VaultStore, force = false): { synced: boolean; memories: number } {
  const pending = vault.changedSinceCommit();
  if (pending.length) vault.commitPending(`hifz: edit ${pending.join(" ")}`);
  const head = vaultHead(vault);
  const count = () => (db.query("SELECT count(*) n FROM memories").get() as { n: number }).n;
  if (!force && head && getMeta(db, "vault_head") === head) return { synced: false, memories: count() };
  const ms = vault.all();
  db.transaction(() => {
    if (force) db.run("DELETE FROM memories");
    upsertMemories(db, ms);
    const ids = new Set(ms.map((m) => m.id));
    for (const r of db.query("SELECT id FROM memories").all() as { id: string }[]) if (!ids.has(r.id)) db.run("DELETE FROM memories WHERE id=?", [r.id]);
    setMeta(db, "vault_head", head);
  })();
  return { synced: true, memories: count() };
}
