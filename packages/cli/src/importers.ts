// `hifz import`: bring existing memory into hifz. Each source turns into candidates; the command previews them,
// skips what's already there (same key + body) and writes the rest through the daemon.
//   claude    Claude Code auto-memory (~/.claude/projects/<slug>/memory/*.md)
//   rules     instructions in agent rule files (CLAUDE.md, AGENTS.md, GEMINI.md, .cursorrules, .cursor/rules/*.mdc, ...)
//   json      mem0 exports and any JSON / JSONL list of memories
//   markdown  a notes folder (Obsidian, Notion export, plain md): indexed in place as a project, not copied
import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { basename, join, resolve } from "path";
import { GLOBAL_PROJECT, KINDS, slugName, type Kind } from "@hifz/core";
import { RULES_BEGIN, RULES_END } from "@hifz/adapters";

export interface Candidate {
  kind: Kind;
  body: string;
  key: string;
  project?: string; // explicit project ("*" = global)
  cwd?: string; // or: resolve the project from this directory
  tags: string[];
  from: string; // file (or file:line) it came from, for the preview
}

const hash = (s: string) => createHash("sha256").update(s.replace(/\s+/g, " ").trim().toLowerCase()).digest("hex").slice(0, 10);
const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return null; } };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const ls = (d: string) => { try { return readdirSync(d); } catch { return []; } };
const keyOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "x";

/** YAML-ish frontmatter: top-level `key: value` pairs, plus one level of nesting flattened as parent.child */
export function frontmatter(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  let parent = "";
  for (const l of m[1]!.split(/\r?\n/)) {
    const kv = /^(\s*)([\w-]+):\s*(.*)$/.exec(l);
    if (!kv) continue;
    const [, indent, k, v] = kv;
    if (!indent) { parent = v!.trim() ? "" : k!; if (v!.trim()) meta[k!] = unquote(v!); }
    else if (parent) meta[`${parent}.${k}`] = unquote(v!);
  }
  return { meta, body: text.slice(m[0].length) };
}
const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2");

// ---------- Claude Code auto-memory ----------
const CLAUDE_TYPES: Record<string, Kind> = { user: "preference", feedback: "feedback", project: "fact", reference: "reference" };

/** the cwd Claude recorded for a project folder (first transcript line that has one); slugs alone are lossy */
function claudeProjectCwd(dir: string): string | undefined {
  for (const f of ls(dir).filter((f) => f.endsWith(".jsonl")).slice(0, 5)) {
    const text = read(join(dir, f));
    if (!text) continue;
    for (const l of text.split("\n", 40)) {
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(l);
      if (m) try { return JSON.parse(`"${m[1]}"`); } catch {}
    }
  }
  return undefined;
}

export function claudeMemoryFiles(home: string): string[] {
  const root = join(home, ".claude", "projects");
  return ls(root).flatMap((p) => ls(join(root, p, "memory")).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").map((f) => join(root, p, "memory", f)));
}

export function collectClaude(home: string): Candidate[] {
  const out: Candidate[] = [];
  const cwds = new Map<string, string | undefined>();
  for (const file of claudeMemoryFiles(home)) {
    const text = read(file);
    if (!text) continue;
    const { meta, body } = frontmatter(text);
    const content = body.trim();
    if (!content) continue;
    const type = meta["type"] ?? meta["metadata.type"] ?? "project";
    const kind = CLAUDE_TYPES[type] ?? "fact";
    const projDir = join(file, "..", "..");
    if (!cwds.has(projDir)) cwds.set(projDir, claudeProjectCwd(projDir));
    const at = cwds.get(projDir), cwd = at && resolve(at) !== resolve(home) ? at : undefined; // sessions started in ~ are global
    const name = meta["name"] || basename(file, ".md");
    const lead = meta["description"] ? `${meta["description"]}\n\n` : "";
    out.push({ kind, body: lead + content, key: `claude-${keyOf(name)}`, ...(kind === "preference" || kind === "feedback" || !cwd ? {} : { cwd }),
      tags: ["imported", "claude-memory"], from: file });
  }
  return out;
}

// ---------- agent rule files ----------
export const GLOBAL_RULE_FILES = (home: string) => [
  join(home, ".claude", "CLAUDE.md"), join(home, ".codex", "AGENTS.md"), join(home, ".gemini", "GEMINI.md"),
  join(home, ".config", "opencode", "AGENTS.md"),
];
export function projectRuleFiles(dir: string): string[] {
  const fixed = ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".cursorrules", ".windsurfrules", join(".github", "copilot-instructions.md")]
    .map((f) => join(dir, f)).filter((f) => existsSync(f));
  const rulesDir = join(dir, ".cursor", "rules");
  return [...fixed, ...ls(rulesDir).filter((f) => /\.mdc?$/.test(f)).map((f) => join(rulesDir, f))];
}

const LEGACY = /<!-- mem-begin -->[\s\S]*?<!-- mem-end -->/g;
const OURS = new RegExp(`${RULES_BEGIN}[\\s\\S]*?${RULES_END}`, "g");

/** Split a rules file into standalone instructions: each top-level list item, or each paragraph, under its heading. */
export function splitRules(text: string): { heading: string; body: string }[] {
  const clean = frontmatter(text).body.replace(OURS, "").replace(LEGACY, "").replace(/<!--[\s\S]*?-->/g, "");
  const out: { heading: string; body: string }[] = [];
  let heading = "", cur: string[] = [], fence = false, blank = false;
  const flush = () => {
    const body = cur.join("\n").trim();
    cur = [];
    if (body.replace(/^[-*+]\s+|^\d+[.)]\s+/, "").length >= 12) out.push({ heading, body });
  };
  for (const line of clean.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; cur.push(line); continue; }
    if (fence) { cur.push(line); continue; }
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) { flush(); heading = h[1]!.trim(); continue; }
    if (/^([-*+]|\d+[.)])\s+/.test(line)) { flush(); cur.push(line); blank = false; continue; } // a new top-level item
    if (!line.trim()) { blank = true; continue; }
    // after a blank line, an unindented line starts a new paragraph; an indented one continues a (loose) list item
    if (blank && !/^\s/.test(line)) flush();
    blank = false;
    cur.push(line);
  }
  flush();
  return out;
}

export function collectRules(files: { file: string; project: string }[]): Candidate[] {
  const seen = new Set<string>(), out: Candidate[] = [];
  for (const { file, project } of files) {
    const text = read(file);
    if (!text) continue;
    for (const r of splitRules(text)) {
      const body = r.heading ? `${r.heading}: ${r.body.replace(/^[-*+]\s+|^\d+[.)]\s+/, "")}` : r.body.replace(/^[-*+]\s+|^\d+[.)]\s+/, "");
      const h = hash(body);
      if (seen.has(project + h)) continue; // same rule in CLAUDE.md and AGENTS.md
      seen.add(project + h);
      out.push({ kind: "preference", body, key: `rule-${h}`, project, tags: ["imported", "rules"], from: file });
    }
  }
  return out;
}

// ---------- mem0 / generic JSON ----------
const TEXT_FIELDS = ["memory", "text", "content", "body", "fact", "value"];

/** mem0 `get_all()` / export ({results:[...]} or a list), {memories:[...]}, or JSONL; each record needs a text field */
export function parseJsonMemories(text: string): { body: string; kind?: string; project?: string; tags: string[] }[] {
  let rows: any[];
  try {
    const j = JSON.parse(text);
    rows = Array.isArray(j) ? j : j?.results ?? j?.memories ?? j?.data ?? j?.items ?? [];
  } catch {
    rows = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  }
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r) => {
    if (typeof r === "string") return r.trim() ? [{ body: r.trim(), tags: [] }] : [];
    if (!r || typeof r !== "object") return [];
    const f = TEXT_FIELDS.find((k) => typeof r[k] === "string" && r[k].trim());
    if (!f) return [];
    const cats = r.categories ?? r.metadata?.categories ?? r.tags;
    return [{ body: String(r[f]).trim(), ...(typeof r.kind === "string" ? { kind: r.kind } : {}), ...(typeof r.project === "string" ? { project: r.project } : {}),
      tags: Array.isArray(cats) ? cats.filter((c: unknown) => typeof c === "string") : [] }];
  });
}

export function collectJson(file: string, project?: string): Candidate[] {
  const text = read(file);
  if (text === null) throw new Error(`${file}: can't read`);
  return parseJsonMemories(text).map((r) => {
    const kind = (KINDS as readonly string[]).includes(r.kind ?? "") ? (r.kind as Kind) : "fact";
    const proj = project ?? (r.project && /^[a-z0-9][a-z0-9-]*$/.test(r.project) ? r.project : GLOBAL_PROJECT);
    return { kind, body: r.body, key: `import-${hash(r.body)}`, project: proj, tags: ["imported", ...r.tags.map(slugName).filter(Boolean)], from: file };
  });
}

// ---------- markdown folders ----------
export const NOTE_EXCLUDES = [".obsidian", ".trash", ".git", "node_modules"];

export function countNotes(dir: string, max = 100000): number {
  let n = 0;
  const walk = (d: string) => {
    for (const e of ls(d)) {
      if (n >= max || NOTE_EXCLUDES.includes(e)) continue;
      const p = join(d, e);
      if (isDir(p)) walk(p); else if (/\.mdx?$/i.test(e)) n++;
    }
  };
  walk(dir);
  return n;
}

/** a [projects.<name>] table that indexes the folder in place */
export function notesProjectToml(name: string, dir: string): string {
  return `\n[projects.${name}]   # added by hifz import\npath = ${JSON.stringify(dir)}\ndocGlobs = ["**/*.md", "**/*.mdx"]\nexclude = ${JSON.stringify(NOTE_EXCLUDES)}\n`;
}
