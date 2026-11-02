import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AgentId, LiveState, SessionEvent } from "../types";
import { HttpError } from "../api/client";
import { useStore } from "../store";
import { STATE_META, agentHue, clip, hhmm } from "../ui";

export interface WatchTarget { agent: AgentId; id: string; cwd: string; pid?: number }
export interface SessionActs {
  onStop(agent: AgentId, pid: number): void;
  onResume?(t: WatchTarget): void; // continue in a new terminal (forks the conversation)
}

const MAX = 1500;

/** Read-only, live-tailing log of an agent session (any agent, launched by hifz or not). */
export function SessionView({ target, active, acts }: { target: WatchTarget; active: boolean; acts: SessionActs }) {
  const { api } = useStore();
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [title, setTitle] = useState("");
  const [live, setLive] = useState<{ pid: number; state: LiveState | null } | null>(target.pid ? { pid: target.pid, state: null } : null);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [follow, setFollow] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cursor: number | undefined, stop = false, timer: ReturnType<typeof setTimeout> | undefined;
    const pull = async () => {
      try {
        const p = await api.transcript(target.agent, target.id, cursor === undefined ? { tail: 400, cwd: target.cwd } : { since: cursor, cwd: target.cwd });
        if (stop) return;
        cursor = p.next;
        if (p.events.length) setEvents((xs) => [...xs, ...p.events].slice(-MAX));
        if (p.title) setTitle(p.title);
        setLive(p.live);
        setErr("");
      } catch (e) {
        if (stop) return;
        const old = e instanceof HttpError && e.status === 404 && e.message === "not found"; // route missing, not session missing
        setErr(old ? "this daemon predates session watching — restart it: launchctl kickstart -k gui/$(id -u)/dev.hifz.daemon" : e instanceof Error ? e.message : String(e));
      }
      if (!stop) timer = setTimeout(pull, document.hidden ? 6000 : 1800);
    };
    void pull();
    return () => { stop = true; clearTimeout(timer); };
  }, [api, target.agent, target.id, target.cwd]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && follow && active) el.scrollTop = el.scrollHeight;
  }, [events, follow, active]);

  const onScroll = () => {
    const el = scroller.current;
    if (el) setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  };
  const toggle = (i: number) => setOpen((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  const st = live?.state ? STATE_META[live.state] : null;
  const hue = agentHue(target.agent);
  const errors = events.filter((e) => e.type === "tool_result" && e.isError).length;
  const tools = events.filter((e) => e.type === "tool").length;

  return (
    <div className="sv" style={{ display: active ? "flex" : "none" }}>
      <div className="sv-head">
        <span className="agent-chip" style={{ color: hue, borderColor: hue }}>{target.agent}</span>
        <span className="clip" style={{ color: "var(--text)", fontWeight: 600 }}>{title || target.id}</span>
        <span className="dim clip">{target.cwd}</span>
        <span className="grow" />
        <span className="dim">{tools} tools{errors ? <> · <span className="danger">{errors} errors</span></> : null}</span>
        {live ? <span className="state-pill" style={{ color: st?.color ?? "var(--muted)", borderColor: st?.color ?? "var(--line-btn)" }}>
          <span className={`dot${live.state === "working" || live.state === "stuck" ? " pulse" : ""}`} style={{ background: st?.color ?? "var(--muted)" }} />{st?.label ?? "live"} · pid {live.pid}
        </span> : <span className="state-pill" style={{ color: "var(--dim)" }}>ended</span>}
        {acts.onResume && <button className="btn" onClick={() => acts.onResume!(target)} title="Continue this conversation in a new terminal (the original keeps running)">Resume in terminal</button>}
        {live && <button className="btn danger" onClick={() => acts.onStop(target.agent, live.pid)} title={`SIGTERM pid ${live.pid}`}>Stop</button>}
      </div>
      <div className="sv-body" ref={scroller} onScroll={onScroll}>
        {err && <div className="sv-row k-error"><span className="g">!</span><span>{err}</span></div>}
        {!err && !events.length && <div className="empty">waiting for transcript…</div>}
        {events.map((e, i) => <Row key={i} e={e} open={open.has(i)} onToggle={() => toggle(i)} />)}
      </div>
      {!follow && <button className="sv-follow btn solid" onClick={() => setFollow(true)}>↓ follow</button>}
    </div>
  );
}

function Row({ e, open, onToggle }: { e: SessionEvent; open: boolean; onToggle: () => void }) {
  const t = e.t ? hhmm(Date.parse(e.t)) : "";
  if (e.type === "user") return <div className="sv-row k-user"><span className="t">{t}</span><span className="g">❯</span><span className="txt">{e.text}</span></div>;
  if (e.type === "assistant") return <div className="sv-row k-assistant"><span className="t">{t}</span><span className="g">◆</span><span className="txt">{e.text}</span></div>;
  if (e.type === "tool") return <div className={`sv-row k-tool${e.isMem ? " mem" : ""}`}><span className="t">{t}</span><span className="g">▸</span><span className="txt"><b>{e.name}</b> {e.input}</span></div>;
  const long = e.text.length > 160 || e.text.includes("\n");
  return (
    <div className={`sv-row k-result${e.isError ? " k-error" : ""}${long ? " long" : ""}`} onClick={long ? onToggle : undefined}>
      <span className="t" /><span className="g">{e.isError ? "✕" : "⎿"}</span>
      <span className="txt">{open || !long ? e.text : clip(e.text.replace(/\s+/g, " "), 160)}{long && <span className="dim"> {open ? "▴" : "▾"}</span>}</span>
    </div>
  );
}
