// Vault: one markdown file per memory at <projectFolder>/<id>.md, git-committed per op (docs/vault.md).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GLOBAL_PROJECT, HifzError, KINDS, STATUSES } from "../types.ts";
import type { Kind, Memory, MemorySource, Status, VaultOp, VaultStore } from "../types.ts";
import { parseFrontmatter, serializeFrontmatter, type FmValue, type FmMap } from "./frontmatter.ts";

export * from "./frontmatter.ts";
export { checkSecret, redact, SECRET_PATTERNS } from "./secrets.ts";

export const ID_RE = /^m[0-9a-z]{1,12}$/;
export const GLOBAL_FOLDER = "_global";
// Slug-safe project names: no slashes, no leading dot/underscore (reserves `_global`, `.git`), no `..`.
const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const AUTHOR = { name: "hifz", email: "hifz@localhost" };

export const isValidId = (id: string) => ID_RE.test(id);
export const isValidProject = (p: string) => p === GLOBAL_PROJECT || (PROJECT_RE.test(p) && !p.includes(".."));

export function projectFolder(project: string): string {
  if (!isValidProject(project)) throw new HifzError("bad_input", `bad project name: ${JSON.stringify(project)}`);
  return project === GLOBAL_PROJECT ? GLOBAL_FOLDER : project;
}
const folderProject = (folder: string) => (folder === GLOBAL_FOLDER ? GLOBAL_PROJECT : folder);

const isoNow = () => new Date().toISOString().slice(0, 19) + "Z";

// Normalizes any parseable date to `YYYY-MM-DDTHH:MM:SSZ`; zone-less input is taken as UTC.
export function normalizeTime(v: string | null | undefined): string | null {
  if (!v) return null;
  let s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += "T00:00:00Z";
  else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(" ", "T") + "Z";
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 19) + "Z";
}

// ---------- file <-> Memory ----------
const str = (v: FmValue | undefined): string | null => (typeof v === "string" ? v : null);
const list = (v: FmValue | undefined): string[] => {
  if (Array.isArray(v)) return v.map((x) => x.trim()).filter(Boolean);
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean);
  return [];
};

export interface ParseHints { id?: string; project?: string; mtime?: string }

// Tolerant of hand edits: missing optional fields get defaults; id/project fall back to filename/folder.
export function parseMemoryFile(text: string, hints: ParseHints = {}): Memory {
  const { data, body } = parseFrontmatter(text);
  const id = str(data.id) ?? hints.id ?? "";
  if (!isValidId(id)) throw new HifzError("bad_input", `bad memory id: ${JSON.stringify(id)}`);
  const project = str(data.project) ?? hints.project ?? "";
  if (!isValidProject(project)) throw new HifzError("bad_input", `${id}: bad project ${JSON.stringify(project)}`);
  const kind = (str(data.kind) ?? "").toLowerCase();
  if (!KINDS.includes(kind as Kind)) throw new HifzError("bad_input", `${id}: bad kind ${JSON.stringify(kind)}`);
  const status = (str(data.status) ?? "active").toLowerCase();
  if (!STATUSES.includes(status as Status)) throw new HifzError("bad_input", `${id}: bad status ${JSON.stringify(status)}`);
  const sup = str(data.supersedes);
  const supersedes = sup ? (/^\d+$/.test(sup) ? "m" + sup : sup) : null;
  if (supersedes && !isValidId(supersedes)) throw new HifzError("bad_input", `${id}: bad supersedes ${JSON.stringify(sup)}`);
  const src: FmMap = data.source && typeof data.source === "object" && !Array.isArray(data.source) ? data.source : {};
  const source: MemorySource = {};
  for (const k of ["agent", "via", "session"] as const) if (src[k]) source[k] = src[k]!;
  if (typeof data.source === "string") source.agent = data.source;
  const fallbackTime = hints.mtime ?? isoNow();
  const created = normalizeTime(str(data.created)) ?? normalizeTime(str(data.updated)) ?? fallbackTime;
  const updated = normalizeTime(str(data.updated)) ?? created;
  return {
    id, project, kind: kind as Kind, status: status as Status, supersedes, source, created, updated, body,
    area: str(data.area) ?? "",
    key: str(data.key) ?? "",
    tags: list(data.tags),
    links: list(data.links),
  };
}

export function serializeMemory(m: Memory): string {
  const source: FmMap = {};
  for (const k of ["agent", "via", "session"] as const) if (m.source?.[k]) source[k] = m.source[k]!;
  return serializeFrontmatter(
    {
      id: m.id,
      project: m.project,
      area: m.area ?? "",
      kind: m.kind,
      key: m.key ?? "",
      status: m.status,
      tags: m.tags ?? [],
      supersedes: m.supersedes,
      links: m.links ?? [],
      source,
      created: m.created,
      updated: m.updated,
    },
    m.body,
  );
}

function validate(m: Memory) {
  if (!isValidId(m.id)) throw new HifzError("bad_input", `bad memory id: ${JSON.stringify(m.id)}`);
  projectFolder(m.project);
  if (!KINDS.includes(m.kind)) throw new HifzError("bad_input", `${m.id}: bad kind ${m.kind}`);
  if (!STATUSES.includes(m.status)) throw new HifzError("bad_input", `${m.id}: bad status ${m.status}`);
  if (m.supersedes !== null && !isValidId(m.supersedes)) throw new HifzError("bad_input", `${m.id}: bad supersedes ${m.supersedes}`);
  if (!m.body?.trim()) throw new HifzError("bad_input", `${m.id}: empty body`);
}

// ---------- git ----------
function git(root: string, args: string[], allowFail = false): string {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: AUTHOR.name, GIT_AUTHOR_EMAIL: AUTHOR.email,
    GIT_COMMITTER_NAME: AUTHOR.name, GIT_COMMITTER_EMAIL: AUTHOR.email,
    GIT_TERMINAL_PROMPT: "0",
  };
  // -c flags keep the user's global hooks/signing/excludes from interfering with vault commits
  const base = ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotepath=false", "-c", `user.name=${AUTHOR.name}`, "-c", `user.email=${AUTHOR.email}`];
  let r;
  try {
    r = Bun.spawnSync(["git", ...base, ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    throw new HifzError("unavailable", `git not available: ${(e as Error).message}`);
  }
  const out = r.stdout.toString();
  if (r.exitCode !== 0 && !allowFail) throw new HifzError("unavailable", `git ${args[0]} failed: ${r.stderr.toString().trim() || out.trim()}`);
  return out;
}

function base36(n: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

export function createVault(root: string): VaultStore {
  root = resolve(root);
  let ready = false;
  // git is optional: without it (or with HIFZ_VAULT_GIT=0) the vault is plain md files, no history
  let gitOk: boolean | undefined;
  const useGit = () => (gitOk ??= process.env.HIFZ_VAULT_GIT !== "0" && !!Bun.which("git"));
  const repo = () => useGit() && existsSync(join(root, ".git"));

  function ensureRepo() {
    if (ready) return;
    mkdirSync(root, { recursive: true });
    if (!useGit()) { ready = true; return; }
    if (!existsSync(join(root, ".git"))) {
      git(root, ["init", "-q"]);
      git(root, ["symbolic-ref", "HEAD", "refs/heads/main"], true);
    }
    const ga = join(root, ".gitattributes");
    if (!existsSync(ga)) {
      writeFileSync(ga, "* text=auto eol=lf\n*.md text eol=lf diff=markdown\n");
      git(root, ["add", "--", ".gitattributes"]);
      git(root, ["commit", "-q", "-m", "hifz: init vault", "--", ".gitattributes"]);
    }
    ready = true;
  }

  const folders = () =>
    existsSync(root)
      ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name)
      : [];

  // every on-disk path for an id (normally one; more if a hand edit copied a file into another folder)
  const pathsOf = (id: string) => folders().map((f) => `${f}/${id}.md`).filter((p) => existsSync(join(root, p))); // "/" on every OS: load() splits on it

  function load(rel: string): Memory {
    const [folder, file] = rel.split("/") as [string, string];
    const abs = join(root, rel);
    const mtime = statSync(abs).mtime.toISOString().slice(0, 19) + "Z";
    return parseMemoryFile(readFileSync(abs, "utf8"), { id: file.slice(0, -3), project: folderProject(folder), mtime });
  }

  function commitPaths(paths: string[], message: string) {
    if (!paths.length || !repo()) return;
    git(root, ["add", "-A", "--", ...paths]);
    const staged = git(root, ["diff", "--cached", "--name-only", "--", ...paths]).trim();
    if (!staged) return; // contents identical to HEAD
    git(root, ["commit", "-q", "--no-verify", "-m", message, "--", ...paths]);
  }

  return {
    root,

    read(id) {
      if (!isValidId(id)) return null;
      for (const p of pathsOf(id)) {
        try { return load(p); } catch { /* unparseable hand edit: try next copy */ }
      }
      return null;
    },

    all() {
      const out: Memory[] = [];
      const seen = new Set<string>();
      for (const f of folders()) {
        for (const name of readdirSync(join(root, f))) {
          if (!name.endsWith(".md") || !isValidId(name.slice(0, -3))) continue;
          try {
            const m = load(`${f}/${name}`);
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            out.push(m);
          } catch { /* skip unparseable files; changedSinceCommit still reports them */ }
        }
      }
      return out;
    },

    save(memories, op, message) {
      if (!memories.length) return;
      memories.forEach(validate);
      ensureRepo();
      const touched = new Set<string>();
      for (const m of memories) {
        const rel = `${projectFolder(m.project)}/${m.id}.md`;
        for (const old of pathsOf(m.id)) if (old !== rel) { rmSync(join(root, old)); touched.add(old); } // project moved
        mkdirSync(join(root, projectFolder(m.project)), { recursive: true });
        writeFileSync(join(root, rel), serializeMemory(m));
        touched.add(rel);
      }
      commitPaths([...touched], message ?? commitMessage(op, memories));
    },

    newId() {
      for (;;) {
        const id = "m" + base36(7);
        if (!/^m\d+$/.test(id) && !pathsOf(id).length) return id; // all-digit ids are reserved for migrated legacy rows
      }
    },

    changedSinceCommit() {
      if (!repo()) return [];
      const out = git(root, ["status", "--porcelain", "-z", "--untracked-files=all"]);
      const ids = new Set<string>();
      const entries = out.split("\0").filter(Boolean);
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        const xy = e.slice(0, 2);
        const path = e.slice(3);
        if (xy[0] === "R" || xy[0] === "C") i++; // -z rename: next entry is the source path
        const m = /^([^/]+)\/(m[0-9a-z]{1,12})\.md$/.exec(path);
        if (m && !m[1]!.startsWith(".")) ids.add(m[2]!);
      }
      return [...ids];
    },

    commitPending(message) {
      ensureRepo();
      if (!repo()) return;
      git(root, ["add", "-A"]);
      const staged = git(root, ["diff", "--cached", "--name-only"]).trim();
      if (staged) git(root, ["commit", "-q", "--no-verify", "-m", message]);
    },
  };
}

// `hifz: <op> <id> <kind>:<key>`; several memories → ids listed; import of many → count.
export function commitMessage(op: VaultOp, memories: Memory[]): string {
  if (op === "import" && memories.length > 3) return `hifz: import ${memories.length} memories`;
  const primary = memories.find((m) => m.status === "active") ?? memories[0]!;
  const ids = [primary.id, ...memories.filter((m) => m !== primary).map((m) => m.id)];
  return `hifz: ${op} ${ids.join(" ")} ${primary.kind}:${primary.key || "-"}`;
}
