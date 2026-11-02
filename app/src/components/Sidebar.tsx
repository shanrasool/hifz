import type { AgentInfo, Alert, LiveSession, Project } from "../types";
import { STATE_META, agentHue } from "../ui";
import { liveName, liveState } from "./AgentCards";

export type View = "mission" | "inbox" | "graph" | "lessons" | "settings";

const I = {
  mission: <><circle cx="8" cy="8" r="6" /><circle cx="8" cy="8" r="2.5" /><path d="M8 8 13 4.5" /></>,
  inbox: <><path d="M2 9.5h3.2l1 1.8h3.6l1-1.8H14" /><path d="M3.5 3h9L14 9.5V13H2V9.5Z" /></>,
  graph: <><circle cx="4" cy="4" r="1.8" /><circle cx="12" cy="5" r="1.8" /><circle cx="7" cy="12" r="1.8" /><path d="M5.6 4.4 10.3 4.8M5 5.6l1.4 4.7M11 6.6 8.2 10.6" /></>,
  lessons: <><path d="M8 2.2 13.5 4.6v3.6c0 3-2.4 5-5.5 5.8C4.9 13.2 2.5 11.2 2.5 8.2V4.6Z" /><path d="m5.6 8 1.7 1.7L10.6 6.4" /></>,
  settings: <><circle cx="8" cy="8" r="2.2" /><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6 5 5M11 11l1.4 1.4M3.6 12.4 5 11M11 5l1.4-1.4" /></>,
  collapse: <path d="M10 3 5 8l5 5" />,
  expand: <path d="m6 3 5 5-5 5" />,
};
export const Icon = ({ d, size = 16 }: { d: keyof typeof I; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{I[d]}</svg>
);

const NAV: { v: View; label: string; key: string }[] = [
  { v: "mission", label: "Mission control", key: "1" },
  { v: "inbox", label: "Inbox", key: "3" },
  { v: "graph", label: "Graph", key: "4" },
  { v: "lessons", label: "Lessons", key: "6" },
  { v: "settings", label: "Settings", key: "⌘," },
];

export function Sidebar(props: {
  collapsed: boolean; onToggle: () => void;
  view: View; go: (v: View) => void;
  inbox: number; alerts: Alert[];
  agents: AgentInfo[]; onAgent: (agent: AgentInfo, l: LiveSession) => void;
  projects: Project[]; project: string; onProject: (name: string) => void;
  mode: "live" | "mock"; connected: boolean; onReconnect: () => void;
}) {
  const { collapsed } = props;
  const live = props.agents.flatMap((a) => a.live.filter((l) => l.sessionId || l.lastPrompt || l.runId).map((l) => ({ a, l })))
    .sort((x, y) => rank(liveState(x.l)) - rank(liveState(y.l)));
  const badge = (v: View) => (v === "inbox" ? props.inbox : v === "lessons" ? props.alerts.filter((a) => a.severity === "warn").length || props.alerts.length : 0);
  const status = props.mode === "mock" ? { c: "var(--danger)", t: "mock data — daemon unreachable" } : props.connected ? { c: "var(--accent)", t: "daemon connected" } : { c: "var(--amber)", t: "event stream offline" };
  return (
    <nav className={`sidebar${collapsed ? " collapsed" : ""}`} aria-label="Sidebar">
      <div className="sb-section">
        {NAV.map((n) => {
          const b = badge(n.v);
          const warn = n.v === "lessons" && props.alerts.some((a) => a.severity === "warn");
          return (
            <button key={n.v} className="sb-item" aria-current={props.view === n.v ? "page" : undefined} onClick={() => props.go(n.v)} title={collapsed ? `${n.label} (${n.key})` : n.key}>
              <Icon d={n.v} />
              {!collapsed && <span className="grow">{n.label}</span>}
              {b > 0 && <span className={`sb-badge${warn ? " warn" : ""}${collapsed ? " dot" : ""}`}>{collapsed ? "" : b}</span>}
            </button>
          );
        })}
      </div>

      <div className="sb-section grow-y">
        {!collapsed && <div className="sb-title">Agents <span className="dim">{live.length}</span></div>}
        <div className="sb-scroll">
          {live.map(({ a, l }) => {
            const st = liveState(l);
            const meta = STATE_META[st];
            const where = l.scope.project ? `${l.scope.project}${l.scope.area ? "/" + l.scope.area : ""}` : l.cwd.replace(/^.*\//, "") || "~";
            return (
              <button key={`${a.id}:${l.pid}`} className="sb-agent" onClick={() => props.onAgent(a, l)}
                title={`${a.id} · ${where} · pid ${l.pid}\n${liveName(l)}\n${meta.label}: ${meta.hint}${l.lastTool ? `\n▸ ${l.lastTool}` : ""}`}>
                <span className="sb-mark" style={{ borderColor: agentHue(a.id) }}>
                  <span className={`sb-state${st === "working" || st === "stuck" ? " pulse" : ""}`} style={{ background: meta.color }} />
                </span>
                {!collapsed && (
                  <span className="sb-agent-txt">
                    <span className="row" style={{ gap: 6 }}><b style={{ color: agentHue(a.id) }}>{a.id}</b><span className="muted clip">{where}</span><span className="grow" /><span style={{ color: meta.color }}>{meta.label}</span></span>
                    <span className="clip dim">{liveName(l)}</span>
                  </span>
                )}
              </button>
            );
          })}
          {!live.length && !collapsed && <div className="dim sb-empty">no live agents</div>}
        </div>
      </div>

      {!collapsed && (
        <div className="sb-section">
          <div className="sb-title">Projects</div>
          <div className="sb-scroll" style={{ maxHeight: 180 }}>
            {[{ name: "", label: "all projects", n: undefined as number | undefined }, ...props.projects.map((p) => ({ name: p.name, label: p.name, n: p.counts?.memories }))].map((p) => (
              <button key={p.name || "__all"} className="sb-proj" aria-current={props.project === p.name ? "true" : undefined} onClick={() => props.onProject(p.name)}>
                <span className="clip grow">{p.label}</span>{p.n !== undefined && <span className="dim">{p.n}</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="sb-foot">
        <button className="sb-item" onClick={props.mode === "mock" ? props.onReconnect : undefined} title={status.t} style={{ cursor: props.mode === "mock" ? "pointer" : "default" }}>
          <span className="sb-conn" style={{ background: status.c }} />
          {!collapsed && <span className="grow muted">{props.mode === "mock" ? "mock · retry" : props.connected ? "daemon live" : "events offline"}</span>}
        </button>
        <button className="sb-item" onClick={props.onToggle} title={collapsed ? "Expand sidebar (⌘B)" : "Collapse sidebar (⌘B)"} aria-label="Toggle sidebar">
          <Icon d={collapsed ? "expand" : "collapse"} />{!collapsed && <span className="grow muted">collapse</span>}{!collapsed && <kbd>⌘B</kbd>}
        </button>
      </div>
    </nav>
  );
}

const rank = (s: string) => ({ stuck: 0, working: 1, waiting: 2, idle: 3 })[s] ?? 4;
