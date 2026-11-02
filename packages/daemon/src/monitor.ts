// Session monitor: tails every live agent's transcript to say what it is doing (state + recent activity) and to raise
// self-improvement alerts — error loops, repeated identical calls, user corrections — each with the past lessons that match.
// Detect + suggest only: nothing is ever sent to an agent from here.
import { existsSync, statSync } from "fs";
import { redact } from "@hifz/core";
import type { ActivityItem, AgentAdapter, AgentInfo, Alert, AlertType, HifzCore, HifzEvent, LiveSession, LiveState, SessionEvent, SessionSummary } from "@hifz/core";

const TAIL_START = 512 << 10; // first read of a big jsonl transcript starts this far from its end
const WINDOW = 60; // events kept per session
const ERROR_LOOP = 3; // tool errors in a row
const REPEAT = 4, REPEAT_WINDOW = 12; // identical tool calls among the last N
const FRESH_MS = 15 * 60_000; // only recent events raise alerts
const WAITING_MS = 30 * 60_000; // turn ended this recently = waiting for the user, older = idle
const ACTIVE_MS = 90_000;
const SLOW_POLL_MS = 6000; // sessions without a transcript file to stat are re-read at most this often
const DROP_AFTER = 3; // polls a session may be missing before its alerts clear

export const CORRECTION_RX = /^\s*(no\b|nope\b|stop\b|don'?t\b|do not\b|wrong\b|that'?s (not|wrong)|this is (not|wrong)|you (didn'?t|did not|forgot|broke|missed|ignored)|why (did|are|would) you|undo\b|revert (that|it|this)|i (said|told you|asked)|not what i)/i;
const IGNORE_REPEAT = /todo|task(create|update|list)|^read$/i;

interface Track {
  key: string; agent: string; sessionId: string; pid: number; cwd: string; project: string; runId?: string;
  cursor: number | null; sig: string; readAt: number; missing: number;
  events: SessionEvent[];
}

const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
const ms = (t: string) => { const v = Date.parse(t); return Number.isFinite(v) ? v : 0; };
const fresh = (t: string, now: number) => { const v = ms(t); return !v || now - v < FRESH_MS; }; // undated events count as fresh

function fileSig(p?: string) {
  if (!p) return "";
  try { const s = statSync(p); return `${s.mtimeMs}:${s.size}`; } catch { return ""; }
}

/** Words worth searching lessons with: drop paths, numbers and noise, keep the distinctive ones. */
export function lessonQuery(text: string): string {
  const seen = new Set<string>();
  const words = text.replace(/[\/\\][^\s]*/g, " ").toLowerCase().split(/[^a-z0-9_-]+/)
    .filter((w) => w.length > 3 && !/^\d+$/.test(w) && !STOP.has(w) && !seen.has(w) && seen.add(w));
  return words.slice(0, 8).join(" ");
}
const STOP = new Set(["error", "with", "from", "that", "this", "were", "have", "been", "file", "line", "failed", "into", "when", "your", "will", "then", "there", "which", "could", "would", "should", "please", "just"]);

export function activityOf(events: SessionEvent[]): ActivityItem[] {
  const out: ActivityItem[] = [];
  for (const e of events) {
    if (e.type === "user") out.push({ t: e.t, kind: "user", text: clip(e.text, 160) });
    else if (e.type === "assistant") out.push({ t: e.t, kind: "assistant", text: clip(e.text, 160) });
    else if (e.type === "tool") out.push({ t: e.t, kind: "tool", text: clip(`${e.name}: ${e.input}`, 160) });
    else if (e.isError) out.push({ t: e.t, kind: "error", text: clip(`${e.name ?? "tool"}: ${e.text}`, 160) });
  }
  return out.slice(-8);
}

export function stateOf(events: SessionEvent[], cpu: number, now: number, stuck: boolean): LiveState {
  if (stuck) return "stuck";
  const last = events[events.length - 1];
  const age = last ? now - (ms(last.t) || now) : Infinity;
  if (cpu > 3) return "working";
  if (!last) return "idle";
  if (last.type === "assistant") return age < WAITING_MS ? "waiting" : "idle";
  return age < ACTIVE_MS ? "working" : age < WAITING_MS ? "waiting" : "idle";
}

/** Alerts a window of events raises right now (without lessons). Pure, for tests. */
export function detect(events: SessionEvent[], now: number): { type: AlertType; severity: Alert["severity"]; summary: string; detail: string; count: number }[] {
  const out: ReturnType<typeof detect> = [];
  // error loop: tool results failing back to back, newest first, until the first success
  const results = events.filter((e): e is Extract<SessionEvent, { type: "tool_result" }> => e.type === "tool_result");
  let errs = 0;
  for (let i = results.length - 1; i >= 0 && results[i].isError; i--) errs++;
  const lastErr = results[results.length - 1];
  if (errs >= ERROR_LOOP && lastErr && fresh(lastErr.t, now)) {
    const call = [...events].reverse().find((e) => e.type === "tool");
    const what = call?.type === "tool" ? `${call.name}: ${call.input}` : lastErr.name ?? "tool";
    out.push({ type: "error-loop", severity: "warn", count: errs, summary: `${errs} failing tool calls in a row`, detail: clip(redact(`${what}\n→ ${lastErr.text}`), 500) });
  }
  // repeat: the same call over and over without moving on
  const tools = events.filter((e): e is Extract<SessionEvent, { type: "tool" }> => e.type === "tool" && !e.isMem && !IGNORE_REPEAT.test(e.name)).slice(-REPEAT_WINDOW);
  const counts = new Map<string, { n: number; e: Extract<SessionEvent, { type: "tool" }> }>();
  for (const e of tools) { const k = `${e.name}|${e.input}`; const c = counts.get(k); counts.set(k, { n: (c?.n ?? 0) + 1, e }); }
  const top = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  if (top && top.n >= REPEAT && fresh(top.e.t, now))
    out.push({ type: "repeat", severity: "warn", count: top.n, summary: `same call ${top.n}× in the last ${tools.length}`, detail: clip(redact(`${top.e.name}: ${top.e.input}`), 300) });
  // correction: the user pushing back on what the agent did — a lesson waiting to be written
  const users = events.filter((e): e is Extract<SessionEvent, { type: "user" }> => e.type === "user");
  const corr = users.filter((e) => CORRECTION_RX.test(e.text));
  const lastUser = users[users.length - 1];
  if (lastUser && corr.includes(lastUser) && fresh(lastUser.t, now))
    out.push({ type: "correction", severity: "info", count: corr.length, summary: corr.length > 1 ? `corrected ${corr.length}× this session` : "user corrected the agent", detail: clip(redact(lastUser.text), 400) });
  return out;
}

export interface MonitorDeps {
  core: Pick<HifzCore, "search">;
  adapters: Map<string, AgentAdapter>;
  emit: (e: HifzEvent) => void;
  sessionInfo?: (agent: string, id: string) => SessionSummary | null; // cached summary (title, transcriptPath)
}

export class SessionMonitor {
  private tracks = new Map<string, Track>();
  private open = new Map<string, Alert>();
  private dismissed = new Map<string, string>(); // alert id → detail it was dismissed at
  private lessonCache = new Map<string, Alert["lessons"]>();
  private hits = new Map<string, number>(); // lesson id → times suggested
  private inflight: Promise<boolean> | null = null;
  history: Alert[] = []; // recently raised, newest last (for lesson review)

  constructor(private d: MonitorDeps) {}

  get alerts(): Alert[] { return [...this.open.values()].sort((a, b) => b.at.localeCompare(a.at)); }
  lessonHits(id: string) { return this.hits.get(id) ?? 0; }

  dismiss(id: string): boolean {
    const a = this.open.get(id);
    if (!a) return false;
    this.dismissed.set(id, a.detail);
    this.open.delete(id);
    this.d.emit({ type: "alert.cleared", id });
    return true;
  }

  /** Re-apply cached state to a fresh agent scan synchronously, so readers never see a live session without it. */
  apply(agents: AgentInfo[]) {
    const now = Date.now();
    for (const a of agents) for (const l of a.live) {
      const t = l.sessionId ? this.tracks.get(`${a.id}:${l.sessionId}`) : undefined;
      if (t) this.decorate(l, t, now);
    }
  }

  /** Read new transcript events for every live session, refresh alerts. Resolves true when anything changed. */
  observe(agents: AgentInfo[]): Promise<boolean> {
    return (this.inflight ??= this.run(agents).finally(() => { this.inflight = null; }));
  }

  private async run(agents: AgentInfo[]): Promise<boolean> {
    let changed = false;
    const now = Date.now();
    const seen = new Set<string>();
    for (const a of agents) {
      const adapter = this.d.adapters.get(a.id);
      if (!adapter) continue;
      for (const l of a.live) {
        if (!l.sessionId) continue;
        const key = `${a.id}:${l.sessionId}`;
        seen.add(key);
        let t = this.tracks.get(key);
        if (!t) {
          t = { key, agent: a.id, sessionId: l.sessionId, pid: l.pid, cwd: l.cwd, project: l.scope.project, cursor: null, sig: "", readAt: 0, missing: 0, events: [] };
          this.tracks.set(key, t);
        }
        Object.assign(t, { pid: l.pid, cwd: l.cwd, project: l.scope.project, missing: 0, ...(l.runId ? { runId: l.runId } : {}) });
        const info = this.d.sessionInfo?.(a.id, l.sessionId) ?? null;
        const path = l.transcriptPath ?? info?.transcriptPath;
        if (!l.title && info?.title) l.title = info.title;
        try { if (await this.read(adapter, t, l, path, now)) changed = true; } catch { /* unreadable transcript: no activity, no alerts */ }
        if (await this.evaluate(t, now)) changed = true;
        this.decorate(l, t, now);
        await new Promise((r) => setTimeout(r, 0)); // never hold the event loop across many sessions
      }
    }
    for (const [key, t] of this.tracks) {
      if (seen.has(key) || ++t.missing < DROP_AFTER) continue;
      this.tracks.delete(key);
      for (const id of [...this.open.keys()]) if (id.startsWith(key + ":")) { this.open.delete(id); this.d.emit({ type: "alert.cleared", id }); changed = true; }
    }
    return changed;
  }

  private async read(adapter: AgentAdapter, t: Track, l: LiveSession, path: string | undefined, now: number): Promise<boolean> {
    const sig = fileSig(path);
    if (t.cursor !== null && (sig ? sig === t.sig : now - t.readAt < SLOW_POLL_MS)) return false;
    let from = t.cursor ?? 0;
    if (t.cursor === null && path?.endsWith(".jsonl") && existsSync(path)) {
      try { from = Math.max(0, statSync(path).size - TAIL_START); } catch {}
    }
    const s = { agent: l.agent, id: l.sessionId!, cwd: l.cwd, scope: l.scope, started: "", turns: 0, toolCalls: 0, memReads: 0, memWrites: [], ...(path ? { transcriptPath: path } : {}) } as SessionSummary;
    const { events, nextByte } = await adapter.transcript(s, { fromByte: from });
    t.cursor = nextByte; t.sig = sig; t.readAt = now;
    if (!events.length) return false;
    t.events = [...t.events, ...events].slice(-WINDOW);
    return true;
  }

  private async evaluate(t: Track, now: number): Promise<boolean> {
    let changed = false;
    const found = detect(t.events, now);
    const ids = new Set<string>();
    for (const f of found) {
      const id = `${t.key}:${f.type}`;
      ids.add(id);
      if (this.dismissed.get(id) === f.detail) continue;
      this.dismissed.delete(id);
      const prev = this.open.get(id);
      if (prev && prev.detail === f.detail && prev.count === f.count) continue;
      const lessons = await this.lessonsFor(f.detail, t.project);
      const alert: Alert = { id, agent: t.agent as Alert["agent"], pid: t.pid, sessionId: t.sessionId, cwd: t.cwd, project: t.project, ...f,
        at: new Date(now).toISOString().slice(0, 19) + "Z", lessons, ...(t.runId ? { runId: t.runId } : {}) };
      if (!prev) for (const x of lessons) this.hits.set(x.id, (this.hits.get(x.id) ?? 0) + 1);
      this.open.set(id, alert);
      this.history = [...this.history.filter((h) => h.id !== id), alert].slice(-100);
      this.d.emit({ type: "alert.raised", alert });
      changed = true;
    }
    for (const id of [...this.open.keys()]) {
      if (!id.startsWith(t.key + ":") || ids.has(id)) continue;
      this.open.delete(id);
      this.d.emit({ type: "alert.cleared", id });
      changed = true;
    }
    return changed;
  }

  private async lessonsFor(text: string, project: string): Promise<Alert["lessons"]> {
    const q = lessonQuery(text);
    if (!q) return [];
    const k = `${project}|${q}`;
    const hit = this.lessonCache.get(k);
    if (hit) return hit;
    let out: Alert["lessons"] = [];
    try {
      const res = await this.d.core.search(q, { mode: "keyword", docs: false, limit: 12, ...(project ? { project } : {}) });
      out = res.flatMap((h) => h.type === "memory" && (h.kind === "feedback" || (h.kind === "decision" && /^REJECTED:/i.test(h.body)))
        ? [{ id: h.id, kind: h.kind, body: clip(h.body, 280) }] : []).slice(0, 3);
    } catch {}
    if (this.lessonCache.size > 500) this.lessonCache.clear();
    this.lessonCache.set(k, out);
    return out;
  }

  private decorate(l: LiveSession, t: Track, now: number) {
    const alerts = [...this.open.values()].filter((a) => a.id.startsWith(t.key + ":"));
    l.state = stateOf(t.events, l.cpu, now, alerts.some((a) => a.severity === "warn"));
    l.activity = activityOf(t.events);
    if (alerts.length) l.alerts = alerts.map((a) => a.id); else delete l.alerts;
  }
}
