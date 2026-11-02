import { useCallback, useEffect, useState } from "react";
import type { Alert, Lesson, Memory } from "../types";
import { useStore } from "../store";
import { C, agentHue, ago, clip } from "../ui";

const TYPE_LABEL: Record<Alert["type"], string> = { "error-loop": "error loop", repeat: "repeating", correction: "corrected" };

export interface LessonActs {
  onWatch(a: Alert): void;
  onNewLesson(seed?: { body: string; project: string; note?: string }): void;
  onEdit(m: Memory): void;
  onOpen(id: string): void;
  onHand(a: Alert, text: string): void; // type a known fix into the agent's terminal (hifz-launched PTYs) or copy it
}

/** Self-improvement: live alerts from the session monitor + the lessons every agent gets in hifz_brief. */
export function Lessons({ acts, focusAlert }: { acts: LessonActs; focusAlert: string | null }) {
  const { api, alerts, memories, fail, toast } = useStore();
  const [lessons, setLessons] = useState<Lesson[] | null>(null);
  const [filter, setFilter] = useState("");
  const load = useCallback(() => api.lessons().then(setLessons).catch(fail), [api, fail]);
  useEffect(() => { void load(); }, [load, memories]);
  useEffect(() => {
    if (focusAlert) document.getElementById(`alert-${focusAlert}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focusAlert]);

  const review = (a?: Alert) => api.reviewLessons(a ? { agent: a.agent, sessionId: a.sessionId, cwd: a.cwd } : undefined)
    .then((r) => toast(r.queued ? `reviewing ${r.queued} session${r.queued > 1 ? "s" : ""} for lessons — results land in the inbox` : "nothing to review (capture is off or no alerts yet)"))
    .catch(fail);
  const dismiss = (a: Alert) => api.dismissAlert(a.id).catch(fail);
  const retire = (m: Memory) => api.close(m.id, "done").then(() => { toast(`${m.id} retired`); void load(); }).catch(fail);
  const seedFrom = (a: Alert) => acts.onNewLesson({
    project: a.project || "*",
    body: a.type === "correction" ? `When …, … — not what the agent did ("${clip(a.detail, 120)}"), because …` : `When ${clip(a.detail.split("\n")[0], 80)} fails, … — not retry the same call, because …`,
    note: `from ${a.agent} pid ${a.pid} · ${a.summary}`,
  });

  const shown = (lessons ?? []).filter((l) => !filter || l.body.toLowerCase().includes(filter.toLowerCase()) || l.project.includes(filter));
  const warn = alerts.filter((a) => a.severity === "warn").length;

  return (
    <div className="page lessons">
      <div className="row mono" style={{ font: "600 12px var(--mono)" }}>
        <span>LESSONS</span>
        <span className="muted" style={{ fontWeight: 400 }}>agents watch themselves: stuck or corrected sessions raise alerts, lessons reach every agent through hifz_brief</span>
        <span className="grow" />
        <button className="btn" onClick={() => void review()} title="Re-read sessions that raised alerts with the lesson-only capture prompt">Review recent sessions</button>
        <button className="btn accent" onClick={() => acts.onNewLesson()}>New lesson</button>
      </div>

      <div className="lessons-grid">
        <section className="panel">
          <div className="panel-head"><span>LIVE ALERTS</span><span className="sub">{alerts.length ? `${alerts.length} open${warn ? ` · ${warn} stuck` : ""}` : "all agents healthy"}</span></div>
          <div className="col" style={{ padding: 10, gap: 10, overflow: "auto" }}>
            {!alerts.length && <div className="empty">No agent is looping, failing or being corrected right now.<br /><span className="dim">The daemon tails every live session; alerts appear here and on the agent cards.</span></div>}
            {alerts.map((a) => (
              <article key={a.id} id={`alert-${a.id}`} className={`alert-card ${a.severity}${focusAlert === a.id ? " focus" : ""}`}>
                <div className="row" style={{ gap: 8 }}>
                  <span className="agent-chip" style={{ color: agentHue(a.agent), borderColor: agentHue(a.agent) }}>{a.agent}</span>
                  <span className="mono muted clip">{a.project || a.cwd} · pid {a.pid}</span>
                  <span className="grow" />
                  <span className={`state-pill`} style={{ color: a.severity === "warn" ? C.danger : C.amber, borderColor: a.severity === "warn" ? C.danger : C.amber }}>{TYPE_LABEL[a.type]}</span>
                  <span className="dim mono" style={{ fontSize: 11 }}>{ago(a.at)}</span>
                </div>
                <div style={{ fontWeight: 600 }}>{a.summary}</div>
                <pre className="alert-detail">{a.detail}</pre>
                {a.lessons.length > 0 ? (
                  <div className="col" style={{ gap: 6 }}>
                    <div className="label">known fix{a.lessons.length > 1 ? "es" : ""} from memory</div>
                    {a.lessons.map((l) => (
                      <div key={l.id} className="fix">
                        <span className="cite" onClick={() => acts.onOpen(l.id)}>{l.id}</span>
                        <span className="grow">{l.body}</span>
                        <button className="btn accent" onClick={() => acts.onHand(a, `hifz lesson ${l.id}: ${l.body}`)} title="Type this into the agent's terminal (agents launched by hifz) or copy it">Hand to agent</button>
                      </div>
                    ))}
                  </div>
                ) : <div className="dim" style={{ fontSize: 12 }}>{a.type === "correction" ? "No lesson yet for this correction — save one so no agent repeats it." : "No matching lesson in memory yet."}</div>}
                <div className="row wrap" style={{ gap: 6 }}>
                  <button className="btn" onClick={() => acts.onWatch(a)}>Watch session</button>
                  <button className="btn" onClick={() => seedFrom(a)}>Save as lesson</button>
                  <button className="btn" onClick={() => void review(a)} title="Ask the capture brain to extract lessons from this session (inbox)">Extract lessons</button>
                  <span className="grow" />
                  <button className="btn" onClick={() => void dismiss(a)}>Dismiss</button>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <span>LESSONS</span><span className="sub">{lessons ? `${lessons.length} active` : "loading…"} · fed to agents at session start</span>
            <span className="grow" />
            <input className="field" style={{ width: 180, padding: "3px 6px" }} placeholder="filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </div>
          <div className="col" style={{ overflow: "auto" }}>
            {lessons && !lessons.length && (
              <div className="empty">No lessons yet.<br /><span className="dim">They come from three places: high-confidence user corrections are saved automatically after a session, the rest arrive in the inbox, and you can write one from any alert.</span></div>
            )}
            {shown.map((l) => (
              <div key={l.id} className="lesson-row">
                <div className="row mono" style={{ fontSize: 11, gap: 8 }}>
                  <span className="accent" style={{ cursor: "pointer" }} onClick={() => acts.onOpen(l.id)}>{l.id}</span>
                  <span className="muted">{l.project === "*" ? "all projects" : l.project}</span>
                  {l.source.agent && <span className="dim">via {l.source.agent}</span>}
                  <span className="grow" />
                  {l.hits > 0 && <span className="hits" title="times the monitor suggested this lesson for a live problem">matched {l.hits}×</span>}
                  <span className="dim">{ago(l.updated)} ago</span>
                </div>
                <div className="lesson-body">{l.body}</div>
                <div className="row" style={{ gap: 6 }}>
                  <span className="grow" />
                  <button className="btn" onClick={() => acts.onEdit(l)}>Edit</button>
                  <button className="btn" onClick={() => void retire(l)} title="Mark done: no longer sent to agents">Retire</button>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
