import type { AgentId, AgentInfo, LiveSession, Memory, PermissionMode, Project, RunWithLaunch, SessionSummary } from "../types";
import { AGENT_IDS, C, ago, clip } from "../ui";

export type CardModel =
  | { key: string; type: "live"; agent: AgentInfo; live: LiveSession; count: number }
  | { key: string; type: "run"; run: RunWithLaunch; agent?: AgentInfo }
  | { key: string; type: "idle"; agent: AgentInfo };

const RECENT_RUN_MS = 30 * 60_000;

export function buildCards(agents: AgentInfo[], runs: RunWithLaunch[]): CardModel[] {
  const out: CardModel[] = [];
  const liveRunIds = new Set(agents.flatMap((a) => a.live.map((l) => l.runId).filter(Boolean)));
  for (const a of agents) {
    const withSession = a.live.filter((l) => l.sessionId || l.lastPrompt || l.runId);
    const idle = a.live.filter((l) => !withSession.includes(l));
    for (const l of withSession) out.push({ key: `live:${a.id}:${l.pid}`, type: "live", agent: a, live: l, count: 1 });
    if (idle.length) out.push({ key: `live:${a.id}:idle`, type: "live", agent: a, live: idle[0], count: idle.length });
  }
  for (const r of runs) {
    if (liveRunIds.has(r.id)) continue;
    const recent = Date.now() - Date.parse(r.ended ?? r.created) < RECENT_RUN_MS;
    if (r.status === "pending_approval" || (r.req.headless && (r.status === "running" || r.status === "starting" || recent)))
      out.push({ key: `run:${r.id}`, type: "run", run: r, agent: agents.find((a) => a.id === r.req.agent) });
  }
  for (const a of agents) if (a.installed && !a.live.length && !a.wiring.mcp) out.push({ key: `idle:${a.id}`, type: "idle", agent: a });
  const rank = (c: CardModel) => (c.type === "run" && c.run.status === "pending_approval" ? 0 : c.type === "live" && isActive(c.live) ? 1 : c.type === "run" ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

export const isActive = (l: LiveSession) => (!!l.lastToolAt && Date.now() - Date.parse(l.lastToolAt) < 120_000) || l.cpu > 3;

function Spark({ data }: { data: number[] }) {
  if (data.length < 2) return <svg width={70} height={18} aria-hidden="true" />;
  const max = Math.max(5, ...data);
  const pts = data.map((v, i) => `${((i / (data.length - 1)) * 70).toFixed(1)},${(16 - (v / max) * 14).toFixed(1)}`).join(" ");
  return <svg width={70} height={18} viewBox="0 0 70 18" aria-hidden="true"><polyline points={pts} fill="none" stroke={C.accent} strokeWidth={1.2} /></svg>;
}

export interface CardActions {
  onSelect(key: string): void;
  onAttach(c: CardModel): void;
  onStop(c: CardModel): void;
  onOutput(run: RunWithLaunch): void;
  onRetry(run: RunWithLaunch): void;
  onApprove(run: RunWithLaunch, ok: boolean): void;
  onNewSession(agent: AgentId): void;
  onLink(agent: AgentInfo): void;
}

function Card({ c, sel, cpu, sessions, memories, act }: { c: CardModel; sel: boolean; cpu: Record<number, number[]>; sessions: SessionSummary[]; memories: Memory[]; act: CardActions }) {
  const base = { onClick: () => act.onSelect(c.key), className: `card${sel ? " sel" : ""}` };
  if (c.type === "live") {
    const { live: l, agent: a } = c;
    const active = isActive(l);
    const color = active ? C.accent : "#6F6F78";
    const writes = l.sessionId ? memories.filter((m) => m.source.session === l.sessionId).length : 0;
    const reads = Math.max(0, (l.memCalls ?? 0) - writes);
    const last = sessions.filter((s) => s.agent === a.id).sort((x, y) => (y.ended ?? y.started).localeCompare(x.ended ?? x.started))[0];
    const name = (a.bin && a.id === "cursor" ? "cursor-agent" : a.id) + (c.count > 1 ? ` ×${c.count}` : "");
    const idleSession = !l.sessionId && !l.lastPrompt;
    return (
      <article {...base} style={{ borderTopColor: active ? C.accent : C.idle }}>
        <div className="card-title"><span className="dot" style={{ background: color }} />{name}<span className="grow" /><span className="meta">{c.count > 1 ? "workers" : `pid ${l.pid}`} · {l.startedAgo}</span></div>
        <div className="card-sub">
          {l.cwd} · {[l.model, l.scope.project || "not in a project"].filter(Boolean).join(" · ")}
          {idleSession && ` · ${l.children.length} procs`}{!a.wiring.mcp && " · not hifz-linked"}
        </div>
        <div className={`tool${l.lastTool ? "" : " idle"}`}>{l.lastTool ? `▸ ${l.lastTool}` : idleSession ? "idle — no session" : "idle"}</div>
        <div className="prompt" style={!a.wiring.mcp ? { color: C.text2 } : undefined}>
          {!a.wiring.mcp ? `⚠ hifz MCP not configured in ${a.label}` : l.lastPrompt ? `“${clip(l.lastPrompt, 140)}”` : last ? <span className="muted">last: {last.scope.project || last.cwd} · {ago(last.ended ?? last.started)} ago</span> : <span className="muted">no recent sessions</span>}
        </div>
        <div className="card-foot">
          {!idleSession && <><span>mem r{reads} w{writes}</span>{l.children.length > 0 && <span>sub {l.children.length}</span>}<Spark data={cpu[l.pid] ?? []} /></>}
          <span className="grow" />
          {!a.wiring.mcp ? <button className="btn accent" onClick={(e) => { e.stopPropagation(); act.onLink(a); }}>Link</button>
            : idleSession ? <button className="btn" onClick={(e) => { e.stopPropagation(); act.onNewSession(a.id); }}>New session</button>
            : <>
              <button className="btn" onClick={(e) => { e.stopPropagation(); act.onAttach(c); }}>Attach</button>
              <button className="btn danger" disabled={!l.runId} title={l.runId ? "stop run" : "not launched by hifz"} onClick={(e) => { e.stopPropagation(); act.onStop(c); }}>Stop</button>
            </>}
        </div>
      </article>
    );
  }
  if (c.type === "run") {
    const r = c.run;
    const pending = r.status === "pending_approval";
    const running = r.status === "running" || r.status === "starting";
    const color = pending ? C.danger : running ? C.blue : r.status === "failed" ? C.danger : "#6F6F78";
    return (
      <article {...base} style={{ borderTopColor: pending ? C.danger : running ? C.blue : C.idle }}>
        <div className="card-title"><span className="dot" style={{ background: color }} />{r.req.agent}<span className="grow" /><span className="meta">{r.req.headless ? "headless" : "terminal"} · {ago(r.started ?? r.created)}</span></div>
        <div className="card-sub">spawned by <span style={{ color: r.req.requestedBy === "ui" ? C.text : C.accent }}>{r.req.requestedBy}</span>{r.req.model ? ` · ${r.req.model}` : ""} · {r.req.mode}</div>
        <div className="tool">▸ {r.req.prompt ? clip(r.req.prompt, 80) : "(interactive)"}</div>
        <div className="prompt" style={{ color: pending || r.status === "failed" ? C.danger : C.muted }}>
          {pending ? `wants ${r.req.mode} mode in ${r.req.cwd} · depth ${r.depth} · needs your approval` : `${r.status}${r.ended ? ` · ${ago(r.ended)} ago` : ""}`}
        </div>
        <div className="card-foot">
          {r.exitCode !== undefined && <span>exit {r.exitCode}</span>}
          <span className="grow" />
          {pending ? <>
            <button className="btn danger" onClick={(e) => { e.stopPropagation(); act.onApprove(r, false); }}>Deny</button>
            <button className="btn accent" onClick={(e) => { e.stopPropagation(); act.onApprove(r, true); }}>Approve</button>
          </> : <>
            <button className="btn" onClick={(e) => { e.stopPropagation(); act.onOutput(r); }}>Output</button>
            {running ? <button className="btn danger" onClick={(e) => { e.stopPropagation(); act.onStop(c); }}>Stop</button>
              : <button className="btn" onClick={(e) => { e.stopPropagation(); act.onRetry(r); }}>Retry</button>}
          </>}
        </div>
      </article>
    );
  }
  const a = c.agent;
  return (
    <article {...base}>
      <div className="card-title"><span className="dot" style={{ background: "#6F6F78" }} />{a.id}<span className="grow" /><span className="meta">{a.version ?? "installed"}</span></div>
      <div className="card-sub">{a.label} · not hifz-linked</div>
      <div className="tool idle">idle</div>
      <div className="prompt" style={{ color: C.text2 }}>⚠ hifz MCP not configured in {a.label}</div>
      <div className="card-foot"><span className="grow" /><button className="btn accent" onClick={(e) => { e.stopPropagation(); act.onLink(a); }}>Link</button></div>
    </article>
  );
}

export interface LaunchState { agent: AgentId; mode: PermissionMode; prompt: string; project: string; confirm: { headless: boolean } | null }

export function LaunchCard({ agents, projects, st, set, onLaunch, inputRef }: {
  agents: AgentInfo[]; projects: Project[]; st: LaunchState; set: (p: Partial<LaunchState>) => void;
  onLaunch: (headless: boolean, confirmed: boolean, agent?: AgentId) => void; inputRef: React.RefObject<HTMLInputElement>;
}) {
  const installed = AGENT_IDS.filter((id) => agents.find((a) => a.id === id)?.installed ?? agents.length === 0);
  const modes = agents.find((a) => a.id === st.agent)?.permissionModes ?? [];
  const modeList = modes.length ? modes.map((m) => m.mode) : (["default", "plan", "accept-edits", "auto"] as PermissionMode[]);
  const auto = st.mode === "auto";
  return (
    <article className="card launch">
      <div className="row"><span style={{ font: "600 13px var(--mono)" }}>Launch</span><span className="grow" />
        <select className="field" style={{ width: "auto", padding: "2px 6px", fontSize: 11 }} aria-label="Project" value={st.project} onChange={(e) => set({ project: e.target.value })}>
          <option value="">~ home</option>
          {projects.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
        </select>
      </div>
      {st.confirm ? (
        <div className="col" style={{ gap: 8 }}>
          <div className="warnbox">Launch <b>{st.agent}</b>{st.confirm.headless ? " headless" : ""} in <b>auto</b> mode? It will skip every permission prompt and can edit files and run any command without asking.</div>
          <div className="row"><span className="grow" />
            <button className="btn" onClick={() => set({ confirm: null })}>Cancel</button>
            <button className="btn danger" autoFocus onClick={() => onLaunch(st.confirm!.headless, true)}>Confirm auto launch</button>
          </div>
        </div>
      ) : (
        <>
          <div className="agents mono">
            {installed.map((id) => (
              <button key={id} className="btn" aria-pressed={st.agent === id} onClick={() => { set({ agent: id }); onLaunch(false, false, id); }}>{id}</button>
            ))}
          </div>
          <div className="row">
            <select className="field" style={{ flex: "0 0 auto", width: "auto", padding: "4px 6px", fontSize: 11, color: auto ? C.danger : undefined }} aria-label="Permission mode" value={st.mode} onChange={(e) => set({ mode: e.target.value as PermissionMode })}>
              {modeList.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <input ref={inputRef} className="field" style={{ padding: "4px 6px", fontSize: 11 }} placeholder="prompt (optional)…" value={st.prompt} onChange={(e) => set({ prompt: e.target.value })}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onLaunch(e.shiftKey && (e.metaKey || e.ctrlKey), false); } if (e.key === "Escape") (e.target as HTMLInputElement).blur(); }} />
          </div>
          {auto && <div className="warnbox">auto skips all permission prompts. Each launch asks you to confirm.</div>}
          <div className="mono muted" style={{ fontSize: 11 }}>click to launch · L launch {st.agent} · ⇧⌘L headless</div>
        </>
      )}
    </article>
  );
}

export function AgentCards(props: {
  cards: CardModel[]; selected: string | null; cpu: Record<number, number[]>; sessions: SessionSummary[]; memories: Memory[]; act: CardActions; launch: React.ReactNode;
}) {
  return (
    <section aria-label="Live agents" className="cards">
      {props.cards.map((c) => <Card key={c.key} c={c} sel={props.selected === c.key} cpu={props.cpu} sessions={props.sessions} memories={props.memories} act={props.act} />)}
      {props.launch}
    </section>
  );
}
