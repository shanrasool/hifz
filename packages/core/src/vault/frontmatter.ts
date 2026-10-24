// Strict YAML subset used by vault files (docs/vault.md):
// `key: scalar`, quoted strings, flow lists `[a, b]`, block lists (`- a`), one-level maps (flow `{k: v}` or indented block).
// Scalars are returned as strings (`null`, `~` and empty become null); interpretation is the caller's job.

export type FmMap = Record<string, string | null>;
export type FmValue = string | null | string[] | FmMap;
export type Frontmatter = Record<string, FmValue>;

export class FrontmatterError extends Error {}

const NULLS = new Set(["", "null", "~", "Null", "NULL"]);

class Reader {
  pos = 0;
  constructor(readonly s: string) {}
  peek() { return this.s[this.pos]; }
  done() { return this.pos >= this.s.length; }
  ws() { while (!this.done() && /\s/.test(this.s[this.pos]!)) this.pos++; }
  fail(msg: string): never { throw new FrontmatterError(`${msg} at col ${this.pos + 1}: ${this.s}`); }

  quoted(): string {
    const q = this.s[this.pos++];
    let out = "";
    while (!this.done()) {
      const c = this.s[this.pos++]!;
      if (q === "'") {
        if (c === "'") {
          if (this.peek() === "'") { out += "'"; this.pos++; continue; }
          return out;
        }
        out += c;
      } else {
        if (c === '"') return out;
        if (c !== "\\") { out += c; continue; }
        const e = this.s[this.pos++];
        const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f" };
        if (e && e in simple) out += simple[e];
        else if (e === "u") { out += String.fromCharCode(parseInt(this.s.slice(this.pos, this.pos + 4), 16)); this.pos += 4; }
        else if (e === "x") { out += String.fromCharCode(parseInt(this.s.slice(this.pos, this.pos + 2), 16)); this.pos += 2; }
        else out += "\\" + (e ?? "");
      }
    }
    this.fail("unterminated string");
  }

  // plain or quoted scalar inside a flow collection; stops at any of `stops`
  flowScalar(stops: string): string | null {
    this.ws();
    if (this.peek() === '"' || this.peek() === "'") { const v = this.quoted(); this.ws(); return v; }
    const start = this.pos;
    while (!this.done() && !stops.includes(this.peek()!)) this.pos++;
    const raw = this.s.slice(start, this.pos).trim();
    return NULLS.has(raw) ? null : raw;
  }

  seq(): string[] {
    this.pos++; // [
    const out: string[] = [];
    this.ws();
    if (this.peek() === "]") { this.pos++; return out; }
    for (;;) {
      const v = this.flowScalar(",]");
      if (v !== null) out.push(v);
      this.ws();
      const c = this.s[this.pos++];
      if (c === "]") return out;
      if (c !== ",") this.fail("expected , or ]");
      this.ws();
      if (this.peek() === "]") { this.pos++; return out; } // trailing comma
    }
  }

  map(): FmMap {
    this.pos++; // {
    const out: FmMap = {};
    this.ws();
    if (this.peek() === "}") { this.pos++; return out; }
    for (;;) {
      this.ws();
      let key: string;
      if (this.peek() === '"' || this.peek() === "'") key = this.quoted();
      else {
        const start = this.pos;
        while (!this.done() && !":,}".includes(this.peek()!)) this.pos++;
        key = this.s.slice(start, this.pos).trim();
      }
      this.ws();
      if (this.peek() !== ":") this.fail("expected : in map");
      this.pos++;
      if (!key) this.fail("empty map key");
      out[key] = this.flowScalar(",}");
      this.ws();
      const c = this.s[this.pos++];
      if (c === "}") return out;
      if (c !== ",") this.fail("expected , or }");
      this.ws();
      if (this.peek() === "}") { this.pos++; return out; }
    }
  }

  rest() {
    this.ws();
    if (!this.done() && this.peek() !== "#") this.fail("unexpected trailing text");
  }
}

function stripComment(s: string) {
  const i = s.search(/(^|\s)#/);
  return (i < 0 ? s : s.slice(0, i)).trim();
}

export function parseScalar(raw: string): string | null {
  const s = raw.trim();
  if (s[0] === '"' || s[0] === "'") { const r = new Reader(s); const v = r.quoted(); r.rest(); return v; }
  const v = stripComment(s);
  return NULLS.has(v) ? null : v;
}

export function parseValue(raw: string): FmValue {
  const s = raw.trim();
  if (s[0] === "[" || s[0] === "{") {
    const r = new Reader(s);
    const v = s[0] === "[" ? r.seq() : r.map();
    r.rest();
    return v;
  }
  return parseScalar(s);
}

const KEY_LINE = /^([A-Za-z_][\w.-]*)\s*:(?:\s+(.*)|)$/;

export function parseFrontmatterBlock(block: string): Frontmatter {
  const lines = block.split("\n").map((l) => l.replace(/\r$/, ""));
  const out: Frontmatter = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^\s/.test(line)) throw new FrontmatterError(`unexpected indented line ${i + 1}: ${line}`);
    const m = KEY_LINE.exec(line.trimEnd());
    if (!m) throw new FrontmatterError(`bad line ${i + 1}: ${line}`);
    const key = m[1]!;
    const rest = stripComment(m[2] ?? "") === "" ? "" : (m[2] ?? "");
    if (rest.trim()) { out[key] = parseValue(rest); continue; }
    // empty value: maybe followed by a block list or a one-level block map
    const children: string[] = [];
    while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || /^-(\s|$)/.test(lines[i + 1]!) || !lines[i + 1]!.trim())) {
      if (lines[i + 1]!.trim() && !/^\s*#/.test(lines[i + 1]!)) children.push(lines[i + 1]!.trim());
      i++;
    }
    if (!children.length) out[key] = null;
    else if (children.every((c) => /^-(\s|$)/.test(c))) {
      out[key] = children.map((c) => parseScalar(c.slice(1))).filter((v): v is string => v !== null);
    } else {
      const map: FmMap = {};
      for (const c of children) {
        const cm = KEY_LINE.exec(c);
        if (!cm) throw new FrontmatterError(`bad nested line under ${key}: ${c}`);
        map[cm[1]!] = parseScalar(cm[2] ?? "");
      }
      out[key] = map;
    }
  }
  return out;
}

// Splits `---\n<yaml>\n---\n<body>`. A file without frontmatter yields `{}` and the whole text as body.
export function parseFrontmatter(text: string): { data: Frontmatter; body: string } {
  const t = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const m = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/.exec(t);
  if (!m) return { data: {}, body: t.trim() };
  return { data: parseFrontmatterBlock(m[1] ?? ""), body: t.slice(m[0].length).replace(/^\n+/, "").trimEnd() };
}

// ---------- serialize ----------
const RESERVED = /^(null|~|true|false|yes|no|on|off)$/i;

function needsQuote(s: string) {
  return (
    s === "" ||
    s !== s.trim() ||
    RESERVED.test(s) ||
    /^[-?:,\[\]{}#&*!|>'"%@`]/.test(s) ||
    /[,\[\]{}"'\\\n\r\t]|: |:$| #/.test(s) ||
    /[\u0000-\u001f\u007f]/.test(s)
  );
}

export function formatScalar(v: string | null | undefined): string {
  if (v === null || v === undefined) return "null";
  return needsQuote(v) ? JSON.stringify(v) : v;
}

export function formatValue(v: FmValue | undefined): string {
  if (Array.isArray(v)) return `[${v.map(formatScalar).join(", ")}]`;
  if (v && typeof v === "object") {
    return `{${Object.entries(v).map(([k, x]) => `${needsQuote(k) ? JSON.stringify(k) : k}: ${formatScalar(x)}`).join(", ")}}`;
  }
  return formatScalar(v);
}

// Keys are written in insertion order; undefined values are omitted.
export function serializeFrontmatter(data: Record<string, FmValue | undefined>, body: string): string {
  const lines = Object.entries(data).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${formatValue(v)}`);
  const b = body.trim();
  return `---\n${lines.join("\n")}\n---\n${b ? b + "\n" : ""}`;
}
