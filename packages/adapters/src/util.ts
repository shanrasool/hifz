// Small fs / text helpers shared by every adapter. Everything here is read-only.
import { Database } from "bun:sqlite";
import { isPathLike, runnable } from "@hifz/core";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "fs";

/** map with an event-loop turn between items: summarizing a multi-MB transcript is synchronous, and the daemon must stay responsive */
export async function mapYield<T, R>(xs: T[], f: (x: T) => R): Promise<R[]> {
  const out: R[] = [];
  for (const x of xs) { out.push(f(x)); await new Promise((r) => setImmediate(r)); }
  return out;
}

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export const readText = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };
export const readJson = (p: string): any => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
export const parse = (l: string): any => { try { return JSON.parse(l); } catch { return null; } };
export const mtime = (p: string) => { try { return statSync(p).mtimeMs; } catch { return 0; } };
export const fsize = (p: string) => { try { return statSync(p).size; } catch { return 0; } };
export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
export const isoOf = (v: unknown): string => {
  if (typeof v === "number") return iso(v < 1e12 ? v * 1000 : v);
  if (typeof v === "string" && v) { const t = Date.parse(v.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1")); return isNaN(t) ? v : iso(t); }
  return "";
};

/** Bytes [from, to) of a file as a string. */
export function readRange(p: string, from: number, to: number): string {
  if (to <= from) return "";
  const fd = openSync(p, "r");
  try { const buf = Buffer.alloc(to - from); const n = readSync(fd, buf, 0, buf.length, from); return buf.toString("utf8", 0, n); }
  finally { closeSync(fd); }
}

/** Last `n` bytes of a file as lines (first partial line dropped). */
export function tailLines(p: string, n = 262144): string[] {
  try {
    const sz = statSync(p).size, start = Math.max(0, sz - n);
    const lines = readRange(p, start, sz).split("\n");
    if (start > 0) lines.shift();
    return lines.filter(Boolean);
  } catch { return []; }
}

/** First `n` bytes of a file as complete lines. */
export function headLines(p: string, n = 65536): string[] {
  try {
    const lines = readRange(p, 0, Math.min(n, statSync(p).size)).split("\n");
    if (fsize(p) > n) lines.pop();
    return lines.filter(Boolean);
  } catch { return []; }
}

/**
 * Calls `cb` for each complete (newline-terminated, non-empty) line from byte `from`, reading 1 MB at a time;
 * returns the byte after the last complete line. Transcripts run to 100 MB: reading them whole spikes the daemon's
 * memory, and the allocator keeps that peak long after the strings are gone.
 */
export function eachLine(p: string, from: number, cb: (line: string) => void, chunk = 1 << 20): number {
  let fd: number;
  try { fd = openSync(p, "r"); } catch { return Math.max(from, 0); }
  try {
    const sz = fstatSync(fd).size;
    if (from >= sz) return Math.max(from, 0);
    const buf = Buffer.allocUnsafe(chunk);
    let pos = from, next = from, carry: Buffer[] = [];
    while (pos < sz) {
      const n = readSync(fd, buf, 0, Math.min(chunk, sz - pos), pos);
      if (n <= 0) break;
      let start = 0;
      for (let i = buf.indexOf(0x0a); i >= 0 && i < n; i = buf.indexOf(0x0a, i + 1)) {
        let line: string;
        if (carry.length) { carry.push(buf.subarray(start, i)); line = Buffer.concat(carry).toString("utf8"); carry = []; }
        else line = buf.toString("utf8", start, i);
        if (line) cb(line);
        start = i + 1;
        next = pos + start;
      }
      if (start < n) carry.push(Buffer.from(buf.subarray(start, n))); // copy: buf is reused for the next chunk
      pos += n;
    }
    return next;
  } finally { closeSync(fd); }
}

/** Complete JSONL lines starting at byte `from`; returns the byte after the last complete line. */
export function jsonlFrom(p: string, from = 0): { lines: string[]; next: number } {
  const lines: string[] = [];
  const next = eachLine(p, from, (l) => lines.push(l));
  return { lines, next };
}

export const textOf = (c: any): string => typeof c === "string" ? c
  : Array.isArray(c) ? c.filter((x) => typeof x === "string" || ["text", "input_text", "output_text"].includes(x?.type)).map((x) => typeof x === "string" ? x : x.text).join(" ") : "";

const INJECTED = /^\s*<(system-reminder|local-command|command-|task-notification|bash-|user-memory|environment_context|user_instructions|permissions|turn_aborted)/;
export const isRealPrompt = (t: string) => !!t.trim() && !INJECTED.test(t) && !t.startsWith("# AGENTS.md") && !t.startsWith("Caveat:");

export function summarizeInput(inp: any, home = ""): string {
  if (typeof inp === "string") { const j = parse(inp); if (j && typeof j === "object") inp = j; else return clip(inp, 140); }
  if (!inp || typeof inp !== "object") return clip(String(inp ?? ""), 140);
  const v = inp.command ?? inp.cmd ?? inp.file_path ?? inp.filePath ?? inp.pattern ?? inp.q ?? inp.query ?? inp.description ?? inp.prompt ?? inp.url ?? inp.path ?? inp.CommandLine ?? inp.body;
  const s = typeof v === "string" ? v : Array.isArray(v) ? v.join(" ") : JSON.stringify(inp);
  return clip(home ? s.split(home).join("~") : s, 140);
}

// hifz / legacy mem tool names as they appear per agent: mcp__hifz__hifz_search (claude, codex), hifz_hifz_search (opencode),
// hifz_search (gemini/agy/cursor), mem_search ...
const MEM_RX = /(?:^|__|_|\.)(?:hifz|mem)_(search|get|write|close|brief|ask|list)$/;
export function memTool(name: string): "read" | "write" | "other" | null {
  const m = MEM_RX.exec(name ?? "");
  if (!m) return /^mcp__(hifz|mem)__/.test(name ?? "") ? "other" : null;
  return m[1] === "write" ? "write" : m[1] === "close" ? "other" : "read";
}
export const writtenId = (text: string) => /^\s*(?:ok\s+)?(m[0-9a-z]{1,12})\b/.exec(text ?? "")?.[1] ?? null;

/** Open a SQLite db read-only; falls back to immutable mode (no -shm/WAL access) when the normal read-only open fails. */
export function openRo(p: string): Database | null {
  if (!existsSync(p)) return null;
  try { const d = new Database(p, { readonly: true }); d.query("select 1").get(); return d; } catch {}
  try { return new Database("file://" + encodeURI(p) + "?immutable=1", { readonly: true }); } catch { return null; }
}

export type Exec = (cmd: string, args: string[]) => string | Promise<string>;
// async so a slow `--version` (gemini takes ~0.75s) never blocks the daemon's event loop
export const execDefault: Exec = async (cmd, args) => {
  const p = Bun.spawn(runnable([cmd, ...args]), { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, NO_COLOR: "1" }, windowsHide: true } as any);
  const t = setTimeout(() => { try { p.kill(); } catch {} }, 4000);
  try {
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return out + "\n" + err;
  } finally { clearTimeout(t); }
};

export const shellQuote = (a: string) => /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
// hooks run through a POSIX shell everywhere (Claude Code on Windows uses Git Bash); forward slashes work there and in cmd
// on Windows the shell may be cmd, PowerShell or Git Bash: forward slashes + double quotes work in all three for paths
const hookArg = (a: string) => {
  if (!isPathLike(a)) return shellQuote(a);
  const p = a.replace(/\\/g, "/");
  return process.platform === "win32" ? (/^[\w@%+=:,./-]+$/.test(p) ? p : `"${p}"`) : shellQuote(p);
};
/** Turn the MCP launcher (`... mcp`) into the matching hook command (`... hook <name>`). */
export function hookCommand(mcpCommand: string[], hook: string): string {
  const base = mcpCommand[mcpCommand.length - 1] === "mcp" ? mcpCommand.slice(0, -1) : mcpCommand.length ? mcpCommand : ["hifz"];
  return [...base, "hook", hook].map(hookArg).join(" ");
}

/** Claude-style cwd slug: every non-alphanumeric char becomes "-". */
export const claudeSlug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");
