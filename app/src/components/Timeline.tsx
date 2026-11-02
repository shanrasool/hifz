import { useMemo } from "react";
import type { Memory, SessionSummary } from "../types";
import { AGENT_IDS, agentHue, clip, hexA, hhmm } from "../ui";

const HOUR = 3600_000;

export function Timeline({ sessions, memories, onMemory, focused }: { sessions: SessionSummary[]; memories: Memory[]; onMemory: (id: string) => void; focused: boolean }) {
  const now = Date.now();
  const { t0, t1, ticks, lanes } = useMemo(() => {
    const starts = sessions.map((s) => Date.parse(s.started)).filter((t) => !Number.isNaN(t));
    const earliest = Math.min(now - 8 * HOUR, ...starts.filter((t) => t > now - 24 * HOUR));
    const t0 = Math.floor(earliest / (2 * HOUR)) * 2 * HOUR;
    const t1 = now + 0.1 * HOUR;
    const step = t1 - t0 > 13 * HOUR ? 4 * HOUR : 2 * HOUR;
    const ticks: number[] = [];
    for (let t = t0; t <= t1; t += step) ticks.push(t);
    const byId = new Map(memories.map((m) => [m.id, m]));
    const agents = [...new Set(sessions.map((s) => s.agent))].sort((a, b) => AGENT_IDS.indexOf(a) - AGENT_IDS.indexOf(b));
    const lanes = agents.map((agent) => ({
      agent,
      sessions: sessions.filter((s) => s.agent === agent && Date.parse(s.ended ?? new Date(now).toISOString()) >= t0).map((s) => {
        const a = Math.max(t0, Date.parse(s.started)), b = s.ended ? Date.parse(s.ended) : now;
        const marks = s.memWrites.map((id, i) => {
          const m = byId.get(id);
          const t = m ? Date.parse(m.created) : a + ((i + 1) / (s.memWrites.length + 1)) * (b - a);
          return { id, t: Math.min(Math.max(t, a), b), body: m?.body };
        });
        return { s, a, b, live: !s.ended, marks };
      }),
    }));
    return { t0, t1, ticks, lanes };
  }, [sessions, memories, now]);

  const pct = (t: number) => `${(((t - t0) / (t1 - t0)) * 100).toFixed(2)}%`;
  return (
    <section id="timeline" aria-label="Cross-agent timeline" className="panel timeline" style={focused ? { borderColor: "#3A3A40" } : undefined}>
      <div className="row mono" style={{ gap: 10, font: "600 12px var(--mono)", marginBottom: 8 }}>
        <span>TIMELINE</span><span className="muted" style={{ fontWeight: 400 }}>today · all projects</span><span className="grow" />
        <span className="muted" style={{ fontWeight: 400 }}>◆ memory written · ▬ session</span>
      </div>
      <div className="lanes">
        {lanes.length === 0 && <div className="dim">no sessions in this window</div>}
        {lanes.map(({ agent, sessions: ss }) => {
          const hue = agentHue(agent);
          const col = { bar: hexA(hue, 0.35), live: hue, mark: hue };
          return (
            <div className="lane" key={agent}>
              <span className="who" style={{ color: hue }}>{agent}</span>
              <div className="track">
                {ss.map(({ s, a, b, live }) => (
                  <span key={s.id} className="bar" title={`${s.title ? clip(s.title, 80) + "\n" : ""}${s.scope.project || s.cwd} · ${hhmm(a)}–${live ? "now" : hhmm(b)} · ${s.turns} turns · ${s.memReads} reads`}
                    style={{ left: pct(a), width: `calc(${pct(b)} - ${pct(a)})`, background: live ? col.live : col.bar }} />
                ))}
                {ss.flatMap(({ marks }) => marks).map((m) => (
                  <span key={m.id} className="mark" style={{ left: pct(m.t), color: col.mark }} title={`${m.id}${m.body ? ` · ${clip(m.body, 100)}` : ""}`} onClick={() => onMemory(m.id)}>◆</span>
                ))}
                <span className="now" style={{ left: pct(now) }} />
              </div>
            </div>
          );
        })}
        <div className="lane dim"><span className="who" /><div style={{ flex: 1, position: "relative", height: 14 }}>
          {ticks.map((t) => <span key={t} style={{ position: "absolute", left: pct(t), transform: "translateX(-50%)" }}>{hhmm(t)}</span>)}
        </div></div>
      </div>
    </section>
  );
}
