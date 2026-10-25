import { useEffect, useState } from "react";
import type { InboxItem } from "../types";
import { useKeys } from "../keys";
import { useStore } from "../store";
import { ago, kindColor } from "../ui";

export function Inbox({ active, keysEnabled, onEdit, onOpenMemory }: { active: boolean; keysEnabled: boolean; onEdit: (item: InboxItem) => void; onOpenMemory: (id: string) => void }) {
  const { inbox, api, fail, toast } = useStore();
  const [sel, setSel] = useState(0);
  const items = [...inbox].sort((a, b) => b.created.localeCompare(a.created));
  const cur = items[Math.min(sel, items.length - 1)];
  useEffect(() => { if (sel >= items.length && items.length) setSel(items.length - 1); }, [items.length, sel]);

  const keep = (it: InboxItem) => api.acceptInbox(it.id).then((r) => toast(`kept → ${r.id}${r.superseded ? ` (supersedes ${r.superseded})` : ""}`)).catch(fail);
  const drop = (it: InboxItem) => api.rejectInbox(it.id).then(() => toast(`dropped ${it.id}`)).catch(fail);

  useKeys((c) => {
    if (c === "j" || c === "ArrowDown") { setSel((i) => Math.min(items.length - 1, i + 1)); return true; }
    if (c === "k" || c === "ArrowUp") { setSel((i) => Math.max(0, i - 1)); return true; }
    if (!cur) return;
    if (c === "y") { void keep(cur); return true; }
    if (c === "x") { void drop(cur); return true; }
    if (c === "e" || c === "Enter") { onEdit(cur); return true; }
  }, active && keysEnabled);

  return (
    <div className="page">
      <div className="row mono" style={{ font: "600 12px var(--mono)" }}>
        <span>INBOX</span><span className="muted" style={{ fontWeight: 400 }}>{items.length} auto-captured candidates · nothing is saved until you keep it</span>
        <span className="grow" /><span className="muted" style={{ fontWeight: 400 }}>J/K step · Y keep · E edit · X drop</span>
      </div>
      {items.length === 0 ? <div className="panel empty">inbox empty — candidates appear here when sessions end</div> : (
        <div className="split">
          <div className="panel list">
            {items.map((it, i) => (
              <div key={it.id} className={`list-item${it === cur ? " active" : ""}`} onClick={() => setSel(i)}>
                <div className="row mono" style={{ fontSize: 11 }}>
                  <span style={{ color: kindColor(it.candidate.kind) }}>{it.candidate.kind}</span>
                  <span className="muted">{it.candidate.project === "*" ? "global" : it.candidate.project ?? "?"}</span>
                  <span className="grow" /><span className="dim">{it.session.agent} · {ago(it.created)} ago</span>
                </div>
                <div style={{ lineHeight: 1.45 }}>{it.candidate.body}</div>
              </div>
            ))}
          </div>
          {cur && (
            <div className="panel detail">
              <div className="row mono" style={{ fontSize: 12 }}>
                <span className="accent">{cur.id}</span><span style={{ color: kindColor(cur.candidate.kind) }}>{cur.candidate.kind}</span>
                <span className="grow" /><div className="conf" title={`confidence ${cur.confidence.toFixed(2)}`}><div style={{ width: `${cur.confidence * 100}%` }} /></div><span className="muted">{Math.round(cur.confidence * 100)}%</span>
              </div>
              <div style={{ fontSize: 15, lineHeight: 1.5 }}>{cur.candidate.body}</div>
              <div className="kv">
                <span>project</span><span>{cur.candidate.project ?? "(from cwd)"}{cur.candidate.area ? `/${cur.candidate.area}` : ""}</span>
                <span>key</span><span>{cur.candidate.key || "—"}</span>
                <span>why</span><span style={{ fontFamily: "var(--sans)" }}>{cur.rationale}</span>
                <span>session</span><span>{cur.session.agent} · {cur.session.id} · {cur.session.cwd}</span>
                {cur.supersedesHint && <><span>supersedes</span><span className="accent" style={{ cursor: "pointer" }} onClick={() => onOpenMemory(cur.supersedesHint!)}>{cur.supersedesHint}</span></>}
              </div>
              <div className="col" style={{ gap: 4 }}><span className="label">evidence</span><div className="tool" style={{ whiteSpace: "pre-wrap" }}>{cur.evidence}</div></div>
              <div className="row"><span className="grow" />
                <button className="btn danger big" onClick={() => void drop(cur)}>Drop <span className="muted">X</span></button>
                <button className="btn big" onClick={() => onEdit(cur)}>Edit <span className="muted">E</span></button>
                <button className="btn solid big" onClick={() => void keep(cur)}>Keep <span className="muted">Y</span></button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
