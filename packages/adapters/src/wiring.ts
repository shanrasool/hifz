// Config-file editing for install/uninstall: JSON (indent preserved), TOML tables, markdown rule blocks.
// Edits are computed in memory first; `applyEdits` writes them (with *.bak-hifz backups) only when not a dry run.
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { WiringChange } from "@hifz/core";
import { readText } from "./util.ts";
import { RULES_BEGIN, RULES_END, rulesBlock } from "./rules.ts";

export interface Edit { file: string; before: string | null; after: string | null; summary: string; remove?: boolean } // after null = unparseable, skip; remove = delete the file

export function applyEdits(edits: Edit[], dryRun: boolean): WiringChange[] {
  return edits.map((e) => {
    if (e.remove) {
      if (e.before === null) return { file: e.file, action: "none", summary: e.summary };
      if (!dryRun) rmSync(e.file, { force: true });
      return { file: e.file, action: "delete", summary: e.summary };
    }
    if (e.after === null || e.after === e.before) return { file: e.file, action: "none", summary: e.summary };
    const action = e.before === null ? "create" : "modify";
    const backup = action === "modify" ? e.file + ".bak-hifz" : undefined;
    if (!dryRun) {
      mkdirSync(dirname(e.file), { recursive: true });
      if (backup && !existsSync(backup)) copyFileSync(e.file, backup); // keep the oldest pre-hifz copy
      writeFileSync(e.file, e.after);
    }
    return { file: e.file, action, summary: e.summary, ...(backup ? { backup } : {}) };
  });
}

// ---------- JSON ----------
const indentOf = (s: string) => /\n([ \t]+)"/.exec(s)?.[1] ?? "  ";

/** Edit a JSON file through `fn` (mutate in place; return a summary or null for "no change"). */
export function jsonEdit(file: string, fn: (obj: any) => string | null): Edit {
  const before = readText(file);
  let obj: any;
  try { obj = before === null || !before.trim() ? {} : JSON.parse(before); } catch { return { file, before, after: null, summary: "not valid JSON; left untouched" }; }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { file, before, after: null, summary: "unexpected JSON shape; left untouched" };
  const summary = fn(obj);
  if (summary === null) return { file, before, after: before, summary: "already up to date" };
  const nl = before === null || before.endsWith("\n") ? "\n" : "";
  return { file, before, after: JSON.stringify(obj, null, before ? indentOf(before) : 2) + nl, summary };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Set obj[key][name] = value (creating obj[key]); null summary when unchanged. */
export function setEntry(obj: any, key: string, name: string, value: unknown, label: string): string | null {
  obj[key] ??= {};
  if (same(obj[key][name], value)) return null;
  const had = name in obj[key];
  obj[key][name] = value;
  return `${had ? "update" : "add"} ${label}`;
}
export function deleteEntry(obj: any, key: string, name: string, label: string): string | null {
  if (!obj?.[key] || !(name in obj[key])) return null;
  delete obj[key][name];
  return `remove ${label}`;
}

// ---------- TOML (text level: replace or append one table and its sub-tables) ----------
const HEADER_RX = /^\s*\[\[?\s*([A-Za-z0-9_\-"'. ]+?)\s*\]\]?\s*(#.*)?$/;
const normKey = (k: string) => k.split(".").map((p) => p.trim().replace(/^["']|["']$/g, "")).join(".");
const tomlStr = (s: string) => JSON.stringify(s);

export function tomlTable(name: string, fields: Record<string, string | string[]>): string {
  const lines = [`[${name}]`];
  for (const [k, v] of Object.entries(fields)) lines.push(`${k} = ${Array.isArray(v) ? `[${v.map(tomlStr).join(", ")}]` : tomlStr(v)}`);
  return lines.join("\n") + "\n";
}

/** Locate table `name` (+ `name.*` sub-tables): [startLine, endLine) or null. */
function findTable(lines: string[], name: string): [number, number] | null {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = HEADER_RX.exec(lines[i]);
    if (!m) continue;
    const k = normKey(m[1]);
    const ours = k === name || k.startsWith(name + ".");
    if (start < 0 && ours) start = i;
    else if (start >= 0 && !ours) {
      let end = i; // leave blank lines / comments that precede the next table with it
      while (end > start + 1 && (!lines[end - 1].trim() || lines[end - 1].trim().startsWith("#"))) end--;
      return [start, end];
    }
  }
  if (start < 0) return null;
  let end = lines.length;
  while (end > start + 1 && !lines[end - 1].trim()) end--;
  return [start, end];
}

export const tomlHasTable = (text: string, name: string) => findTable(text.split("\n"), name) !== null;

export function tomlReplaceTable(text: string, name: string, table: string | null): string {
  const lines = text.split("\n");
  const at = findTable(lines, name);
  const body = table === null ? [] : table.replace(/\n$/, "").split("\n");
  if (at) {
    lines.splice(at[0], at[1] - at[0], ...body);
    let out = lines.join("\n");
    if (table === null) out = out.replace(/\n{3,}/g, "\n\n");
    return out;
  }
  if (table === null) return text;
  const trimmed = text.replace(/\s+$/, "");
  return (trimmed ? trimmed + "\n\n" : "") + table;
}

// ---------- markdown rules block ----------
const blockRx = (begin: string, end: string) => new RegExp(`${esc(begin)}[\\s\\S]*?${esc(end)}\\n?`);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const LEGACY_BEGIN = "<!-- mem-begin -->", LEGACY_END = "<!-- mem-end -->";
export const hasRules = (text: string | null) => !!text && text.includes(RULES_BEGIN) && text.includes(RULES_END);
export const hasLegacyRules = (text: string | null) => !!text && text.includes(LEGACY_BEGIN);

/** Insert/refresh the hifz block. A legacy `mem` block is replaced in place (same position) when `replaceLegacy`. */
export function rulesInstall(file: string, replaceLegacy = true): Edit {
  const before = readText(file);
  const block = rulesBlock() + "\n";
  let after: string, summary: string;
  if (hasRules(before)) { after = before!.replace(blockRx(RULES_BEGIN, RULES_END), block); summary = "refresh hifz rules block"; }
  else if (replaceLegacy && hasLegacyRules(before)) { after = before!.replace(blockRx(LEGACY_BEGIN, LEGACY_END), block); summary = "replace legacy mem rules block with hifz block"; }
  else if (before === null || !before.trim()) { after = block; summary = "create rules file with hifz block"; }
  else { after = before.replace(/\s*$/, "\n\n") + block; summary = "append hifz rules block"; }
  if (after === before) summary = "hifz rules block already up to date";
  return { file, before, after, summary };
}

export function rulesUninstall(file: string): Edit {
  const before = readText(file);
  if (!hasRules(before)) return { file, before, after: before, summary: "no hifz rules block" };
  const after = before!.replace(blockRx(RULES_BEGIN, RULES_END), "").replace(/\n{3,}/g, "\n\n");
  return { file, before, after, summary: "remove hifz rules block" };
}

// ---------- lifecycle hooks (Claude-style shape, shared by Claude Code, Codex hooks.json and Gemini settings.json) ----------
// { hooks: { <Event>: [ { matcher, hooks: [ { type: "command", command, timeout } ] } ] } }
export interface HookSpec { event: string; command: string | null; matcher?: string; timeout?: number; extra?: Record<string, unknown> }

/** Ensure exactly one hifz hook per event (ours = command matches `ours`); command null removes it. `legacy` hooks are dropped too. */
export function lifecycleHooks(s: any, specs: HookSpec[], ours: RegExp, legacy?: RegExp): string | null {
  const changes: string[] = [];
  if (s.hooks !== undefined && (typeof s.hooks !== "object" || Array.isArray(s.hooks))) return null; // unknown shape: leave it alone
  s.hooks ??= {};
  for (const sp of specs) {
    const groups: any[] = Array.isArray(s.hooks[sp.event]) ? s.hooks[sp.event] : [];
    let present = false, removed = 0;
    for (const g of groups) {
      if (!Array.isArray(g?.hooks)) continue;
      g.hooks = g.hooks.filter((h: any) => {
        const cmd = String(h?.command ?? "");
        if (sp.command && cmd === sp.command && !present) { present = true; return true; }
        if (ours.test(cmd) || (sp.command && legacy?.test(cmd))) { removed++; return false; }
        return true;
      });
    }
    const kept = groups.filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
    if (sp.command && !present)
      kept.push({ ...(sp.matcher !== undefined ? { matcher: sp.matcher } : {}), hooks: [{ type: "command", command: sp.command, ...(sp.timeout ? { timeout: sp.timeout } : {}), ...sp.extra }] });
    if (removed || (sp.command && !present)) {
      changes.push(sp.command ? `${sp.event}${removed ? ` (replaced ${removed} old hook${removed > 1 ? "s" : ""})` : ""}` : `remove ${sp.event} hifz hook`);
      if (kept.length) s.hooks[sp.event] = kept; else delete s.hooks[sp.event];
    }
  }
  if (!Object.keys(s.hooks).length) delete s.hooks;
  return changes.length ? `hooks: ${changes.join(", ")}` : null;
}

/** Cursor's flat shape: { version: 1, hooks: { <event>: [ { command } ] } } */
export function flatHooks(s: any, event: string, command: string | null, ours: RegExp): string | null {
  if (s.hooks !== undefined && (typeof s.hooks !== "object" || Array.isArray(s.hooks))) return null;
  const list: any[] = Array.isArray(s.hooks?.[event]) ? s.hooks[event] : [];
  const isOurs = (h: any) => ours.test(String(h?.command ?? ""));
  const mine = list.filter(isOurs), want = command ? [{ command }] : [];
  if (same(mine, want)) return null;
  s.hooks ??= {};
  s.version ??= 1;
  const next = [...list.filter((h) => !isOurs(h)), ...want];
  if (next.length) s.hooks[event] = next; else delete s.hooks[event];
  if (!Object.keys(s.hooks).length) delete s.hooks;
  return command ? `hooks: ${event}${mine.length ? " (replaced old hifz hook)" : ""}` : `remove ${event} hifz hook`;
}

/** A file hifz owns outright (e.g. an opencode plugin): write `content`, or delete it when null. */
export function ownedFile(file: string, content: string | null, label: string): Edit {
  const before = readText(file);
  if (content === null) return { file, before, after: null, remove: true, summary: before === null ? `no ${label}` : `remove ${label}` };
  return { file, before, after: content, summary: before === content ? `${label} already up to date` : `${before === null ? "add" : "update"} ${label}` };
}
