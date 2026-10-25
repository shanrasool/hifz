import { useState } from "react";
import { KINDS, type Kind, type Project, type WriteInput } from "../types";

export interface EditorSpec {
  title: string;
  saveLabel: string;
  initial: WriteInput;
  note?: string;
  onSave: (input: WriteInput) => Promise<unknown>;
}

export function MemoryEditor({ spec, projects, onClose }: { spec: EditorSpec; projects: Project[]; onClose: () => void }) {
  const [v, setV] = useState({ ...spec.initial, tags: Array.isArray(spec.initial.tags) ? spec.initial.tags.join(", ") : spec.initial.tags ?? "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const set = (p: Partial<typeof v>) => setV((x) => ({ ...x, ...p }));
  const save = async () => {
    if (!v.body.trim()) { setErr("body is required"); return; }
    setBusy(true);
    try { await spec.onSave({ ...v, body: v.body.trim(), key: v.key?.trim() || undefined, area: v.area?.trim() || undefined, tags: v.tags }); onClose(); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };
  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal narrow" role="dialog" aria-label={spec.title}
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); } }}>
        <div className="modal-head"><span>{spec.title}</span><span className="grow" /><kbd>⌘⏎ save</kbd><kbd>esc</kbd></div>
        <div className="modal-body">
          {spec.note && <div className="muted mono" style={{ fontSize: 11 }}>{spec.note}</div>}
          <div className="row">
            <label className="col grow" style={{ gap: 4 }}><span className="label">kind</span>
              <select className="field" value={v.kind} onChange={(e) => set({ kind: e.target.value as Kind })}>{KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
            <label className="col grow" style={{ gap: 4 }}><span className="label">project</span>
              <select className="field" value={v.project ?? "*"} onChange={(e) => set({ project: e.target.value })}>
                <option value="*">* (global)</option>{projects.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
              </select></label>
          </div>
          <div className="row">
            <label className="col grow" style={{ gap: 4 }}><span className="label">key (same key supersedes)</span><input className="field" value={v.key ?? ""} onChange={(e) => set({ key: e.target.value })} placeholder="topic-slug" /></label>
            <label className="col grow" style={{ gap: 4 }}><span className="label">area</span><input className="field" value={v.area ?? ""} onChange={(e) => set({ area: e.target.value })} /></label>
          </div>
          <label className="col" style={{ gap: 4 }}><span className="label">body</span><textarea className="field" rows={5} autoFocus value={v.body} onChange={(e) => set({ body: e.target.value })} placeholder="1-3 terse sentences" /></label>
          <label className="col" style={{ gap: 4 }}><span className="label">tags</span><input className="field" value={v.tags as string} onChange={(e) => set({ tags: e.target.value })} placeholder="comma, separated" /></label>
          {err && <div className="danger mono" style={{ fontSize: 12 }}>{err}</div>}
          <div className="row"><span className="grow" /><button className="btn" onClick={onClose}>Cancel</button><button className="btn solid" disabled={busy} onClick={() => void save()}>{spec.saveLabel}</button></div>
        </div>
      </div>
    </div>
  );
}

/** Small single-input modal (link, project switch filter). */
export function PromptModal({ title, placeholder, onSubmit, onClose }: { title: string; placeholder: string; onSubmit: (v: string) => void; onClose: () => void }) {
  const [v, setV] = useState("");
  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal narrow" role="dialog" aria-label={title}>
        <div className="modal-head"><span>{title}</span></div>
        <div className="modal-body">
          <input className="field" autoFocus value={v} placeholder={placeholder} onChange={(e) => setV(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } if (e.key === "Enter" && v.trim()) { e.preventDefault(); onSubmit(v.trim()); onClose(); } }} />
        </div>
      </div>
    </div>
  );
}

export function PickerModal({ title, items, onPick, onClose }: { title: string; items: { id: string; label: string; meta?: string }[]; onPick: (id: string) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const list = items.filter((i) => i.label.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal narrow" role="dialog" aria-label={title}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); onClose(); }
          if (e.key === "ArrowDown") { e.preventDefault(); setSel((i) => Math.min(list.length - 1, i + 1)); }
          if (e.key === "ArrowUp") { e.preventDefault(); setSel((i) => Math.max(0, i - 1)); }
          if (e.key === "Enter" && list[sel]) { e.preventDefault(); onPick(list[sel].id); onClose(); }
        }}>
        <div className="palette-input"><span className="accent">{">"}</span><input autoFocus value={q} placeholder={title} onChange={(e) => { setQ(e.target.value); setSel(0); }} /></div>
        <div style={{ overflow: "auto", paddingBottom: 6 }}>
          {list.map((i, n) => (
            <div key={i.id} className={`result${n === sel ? " active" : ""}`} onMouseEnter={() => setSel(n)} onClick={() => { onPick(i.id); onClose(); }}>
              <span className="txt" style={{ color: "var(--text)" }}>{i.label}</span>{i.meta && <span className="meta">{i.meta}</span>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
