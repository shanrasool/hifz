import { homedir } from "os";
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, realpathSync, statSync } from "fs";
import { basename, dirname, join, relative, resolve, sep } from "path";
import { DEFAULT_DOC_GLOBS } from "./config.ts";
import type { HifzConfig, Project, Scope } from "./types.ts";
import { now, slugName } from "./util.ts";

const real = (p: string) => { const a = resolve(p); try { return realpathSync(a); } catch { return a; } };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const hasMarker = (dir: string, markers: string[]) => markers.some((m) => existsSync(join(dir, m)));
// Windows paths are case-insensitive (and drive letters come back as c:\ or C:\)
const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
export const within = (path: string, root: string) => {
  const a = fold(path), r = fold(root);
  return a === r || a.startsWith(r.endsWith(sep) ? r : r + sep);
};

// direct child dirs of each discovery root that contain a marker
export function discover(config: HifzConfig): { name: string; root: string }[] {
  if (!config.discovery.auto) return [];
  const out: { name: string; root: string }[] = [];
  for (const r of config.discovery.roots) {
    let ents;
    try { ents = readdirSync(r, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.startsWith(".") || config.skipDirs.includes(e.name)) continue;
      const full = join(r, e.name);
      if ((e.isDirectory() || (e.isSymbolicLink() && isDir(full))) && hasMarker(full, config.discovery.markers))
        out.push({ name: slugName(e.name), root: real(full) });
    }
  }
  return out.sort((a, b) => a.root.localeCompare(b.root));
}

function uniqueName(name: string, taken: Set<string>) {
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) if (!taken.has(`${name}-${i}`)) return `${name}-${i}`;
}

// projects = config ∪ discovered ∪ registered cwds. Config names win; others get -2, -3 on collision.
export class Projects {
  private list: Project[] = [];
  constructor(private config: HifzConfig, private db: Database) { this.refresh(); }

  refresh(): Project[] {
    const out: Project[] = [];
    const names = new Set<string>(), roots = new Set<string>();
    const add = (name: string, root: string, discovered: boolean, docGlobs?: string[], exclude?: string[]) => {
      if (roots.has(root)) return out.find((p) => p.root === root)!;
      const p: Project = { name: uniqueName(name, names), root, discovered, docGlobs: docGlobs?.length ? docGlobs : [...DEFAULT_DOC_GLOBS], exclude: exclude ?? [] };
      names.add(p.name); roots.add(root); out.push(p);
      return p;
    };
    for (const [name, p] of Object.entries(this.config.projects)) add(name, real(p.path), false, p.docGlobs, p.exclude);
    for (const d of discover(this.config)) add(d.name, d.root, true);
    const reg = this.db.query("SELECT root, name FROM projects ORDER BY registered, root").all() as { root: string; name: string }[];
    for (const r of reg) {
      if (!isDir(r.root)) continue;
      const p = add(r.name, r.root, true);
      if (p.name !== r.name) this.db.run("UPDATE projects SET name=? WHERE root=?", [p.name, r.root]);
    }
    this.list = out;
    return out;
  }

  all(): Project[] { return this.list; }
  get(name: string) { return this.list.find((p) => p.name === name); }

  // most specific (longest) root containing path
  find(path: string): Project | undefined {
    const a = real(path);
    let best: Project | undefined;
    for (const p of this.list) if (within(a, p.root) && (!best || p.root.length > best.root.length)) best = p;
    return best;
  }

  scopeOf(cwd: string): Scope {
    const p = this.find(cwd);
    if (!p) return { project: "", area: "" };
    const first = relative(p.root, real(cwd)).split(sep)[0] || "";
    return { project: p.name, area: first && isDir(join(p.root, first)) ? first : "" };
  }

  // nearest ancestor of cwd containing a marker becomes a project (persisted)
  registerCwd(cwd: string): Project | null {
    const known = this.find(cwd);
    let dir = real(cwd);
    for (;;) {
      if (hasMarker(dir, this.config.discovery.markers)) break;
      const up = dirname(dir);
      if (up === dir) return known ?? null;
      dir = up;
    }
    if (known && known.root.length >= dir.length) return known;
    if (dir === real(homedir()) || dirname(dir) === dir) return known ?? null; // a dotfiles repo at ~ is not a project
    const name = uniqueName(slugName(basename(dir)), new Set(this.list.map((p) => p.name)));
    this.db.run("INSERT OR IGNORE INTO projects(root, name, registered) VALUES(?,?,?)", [dir, name, now()]);
    this.refresh();
    return this.list.find((p) => p.root === dir) ?? null;
  }
}
