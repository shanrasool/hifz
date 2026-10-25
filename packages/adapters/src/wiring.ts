// Config-file editing for install/uninstall: JSON (indent preserved), TOML tables, markdown rule blocks.
// Edits are computed in memory first; `applyEdits` writes them (with *.bak-hifz backups) only when not a dry run.
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { WiringChange } from "@hifz/core";
import { readText } from "./util.ts";
import { RULES_BEGIN, RULES_END, rulesBlock } from "./rules.ts";

export interface Edit { file: string; before: string | null; after: string | null; summary: string } // after null = unparseable, skip

export function applyEdits(edits: Edit[], dryRun: boolean): WiringChange[] {
  return edits.map((e) => {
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
