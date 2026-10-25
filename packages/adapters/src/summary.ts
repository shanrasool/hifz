// Accumulates SessionSummary counters from a stream of SessionEvents (shared by every adapter).
import { statSync } from "fs";
import type { AgentId, Scope, SessionEvent, SessionSummary } from "@hifz/core";
import { clip, memTool, writtenId } from "./util.ts";

export class Summarizer {
  turns = 0; toolCalls = 0; memReads = 0; memWrites: string[] = [];
  title = ""; model = ""; first = ""; last = "";
  private pendingWrites = 0;

  add(e: SessionEvent) {
    if (e.t) { this.first ||= e.t; this.last = e.t > this.last ? e.t : this.last; }
    if (e.type === "user") { this.turns++; this.title ||= clip(e.text.replace(/\s+/g, " ").trim(), 120); }
    else if (e.type === "assistant") { if (e.model) this.model = e.model; }
    else if (e.type === "tool") {
      this.toolCalls++;
      const k = memTool(e.name);
      if (k === "read") this.memReads++;
      else if (k === "write") this.pendingWrites++;
    } else if (e.type === "tool_result" && (e.name ? memTool(e.name) === "write" : this.pendingWrites > 0)) {
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      const id = writtenId(e.text);
      if (id && !this.memWrites.includes(id)) this.memWrites.push(id);
    }
  }

  build(agent: AgentId, id: string, cwd: string, scope: Scope, extra: Partial<SessionSummary> = {}): SessionSummary {
    // extra (store metadata) wins, except start/end which prefer real event times
    const s: SessionSummary = {
      agent, id, cwd, scope, started: "",
      ...(this.title ? { title: this.title } : {}),
      ...(this.model ? { model: this.model } : {}),
      turns: this.turns, toolCalls: this.toolCalls, memReads: this.memReads, memWrites: this.memWrites,
      ...extra,
    };
    s.started = this.first || extra.started || "";
    const ended = this.last || extra.ended;
    if (ended) s.ended = ended;
    return s;
  }
}

/** Cache keyed by path, invalidated by mtime+size (transcripts reach many MB). */
export class FileCache<T> {
  private m = new Map<string, { k: string; v: T }>();
  get(p: string, make: () => T): T {
    let k = "";
    try { const st = statSync(p); k = st.mtimeMs + ":" + st.size; } catch {}
    const hit = this.m.get(p);
    if (hit && hit.k === k) return hit.v;
    const v = make();
    this.m.set(p, { k, v });
    return v;
  }
}

export function filterSessions(list: SessionSummary[], opts: { since?: string; cwd?: string; limit?: number }): SessionSummary[] {
  const since = opts.since ? Date.parse(opts.since) : 0;
  return list
    .filter((s) => (!opts.cwd || s.cwd === opts.cwd) && (!since || Date.parse(s.ended || s.started) >= since))
    .sort((a, b) => (b.ended || b.started).localeCompare(a.ended || a.started))
    .slice(0, opts.limit ?? 50);
}
