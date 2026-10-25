import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { AskEvent, ChunkView, SearchHit } from "../types";
import { useStore } from "../store";
import { citeRe, clip, kindColor } from "../ui";

export interface PaletteAction { label: string; hint?: string; run: () => void }

interface AskState { running: boolean; steps: string[]; answer: string; error?: string; ms?: number; q: string }

export function CiteText({ text, onCite }: { text: string; onCite: (id: string) => void }) {
  const parts: (string | { id: string })[] = [];
  let last = 0;
  for (const m of text.matchAll(citeRe)) {
    parts.push(text.slice(last, m.index), { id: m[1] });
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts.map((p, i) => typeof p === "string" ? <Fragment key={i}>{p}</Fragment> : (
    <button key={i} className={`cite${p.id.startsWith("c") ? " doc" : ""}`} onClick={() => onCite(p.id)}>{p.id}</button>
  ))}</>;
}

export function Overlay({ mode, initial, project, actions, onClose, onOpenMemory }: {
  mode: "palette" | "ask"; initial: string; project: string; actions: PaletteAction[]; onClose: () => void; onOpenMemory: (id: string) => void;
}) {
  const { api, fail } = useStore();
  const [q, setQ] = useState(initial);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [sel, setSel] = useState(-1);
  const [ask, setAsk] = useState<AskState | null>(null);
  const [chunk, setChunk] = useState<ChunkView | null>(null);
  const abort = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); return () => abort.current?.abort(); }, []);
  useEffect(() => {
    if (!q.trim()) { setHits([]); return; }
    const t = setTimeout(() => api.search({ q, project: project || undefined, limit: 12 }).then(setHits).catch(() => setHits([])), 140);
    return () => clearTimeout(t);
  }, [q, project, api]);

  const acts = useMemo(() => (mode === "palette" ? actions.filter((a) => !q || a.label.toLowerCase().includes(q.toLowerCase())).slice(0, 6) : []), [mode, actions, q]);
  const mems = hits.filter((h) => h.type === "memory");
  const docs = hits.filter((h) => h.type === "chunk");
  const flat: (SearchHit | PaletteAction)[] = [...acts, ...mems, ...docs];

  const openChunk = (id: string) => api.chunk(id, 1).then(setChunk).catch(fail);
  const cite = (id: string) => (id.startsWith("c") ? void openChunk(id) : onOpenMemory(id));
  const pickItem = (it: SearchHit | PaletteAction) => {
    if ("run" in it) { onClose(); it.run(); }
    else if (it.type === "memory") onOpenMemory(it.id);
    else void openChunk(it.id);
  };

  const runAsk = () => {
    const text = q.trim();
    if (!text) return;
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setChunk(null);
    setAsk({ running: true, steps: [], answer: "", q: text });
    const on = (e: AskEvent) => setAsk((s) => {
      if (!s) return s;
      switch (e.type) {
        case "status": return { ...s, steps: [...s.steps, e.text] };
        case "tool": return { ...s, steps: [...s.steps, `${e.name} ${clip(e.input, 80)}`] };
        case "delta": return { ...s, answer: s.answer + e.text };
        case "citations": return s;
        case "done": return { ...s, running: false, answer: s.answer || e.text, ms: e.ms };
        case "error": return { ...s, running: false, error: e.error };
      }
    });
    api.ask({ q: text, project: project || undefined }, on, ac.signal)
      .then(() => setAsk((s) => (s && s.running ? { ...s, running: false } : s)))
      .catch((e) => setAsk((s) => (s ? { ...s, running: false, error: e instanceof Error ? e.message : String(e) } : s)));
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); if (chunk) setChunk(null); else onClose(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setSel((i) => Math.min(flat.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((i) => Math.max(-1, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); if (sel >= 0 && flat[sel]) pickItem(flat[sel]); else runAsk(); }
  };

  let idx = -1;
  const row = (key: string, content: React.ReactNode, item: SearchHit | PaletteAction) => {
    idx++;
    const i = idx;
    return <div key={key} className={`result${i === sel ? " active" : ""}`} onMouseEnter={() => setSel(i)} onClick={() => pickItem(item)}>{content}</div>;
  };

  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-label={mode === "ask" ? "Ask" : "Command palette"} onKeyDown={onKey}>
        <div className="palette-input">
          <span className="accent">{mode === "ask" ? "?" : ">"}</span>
          <input ref={inputRef} value={q} onChange={(e) => { setQ(e.target.value); setSel(-1); }} placeholder={mode === "ask" ? "ask your memory…  ⏎ ask" : "search, ask or run a command…"} aria-label="Query" />
          {project && <span className="badge">{project}</span>}
          <kbd>⏎ ask</kbd><kbd>esc</kbd>
        </div>
        <div style={{ overflow: "auto" }}>
          {chunk && (
            <div className="ask">
              <div className="row mono" style={{ fontSize: 12 }}><span className="blue">{chunk.id}</span><span className="muted">{chunk.project}/{chunk.path}:{chunk.line} · {chunk.heading}</span><span className="grow" /><button className="btn" onClick={() => setChunk(null)}>back</button></div>
              {chunk.rows.map((r) => <div key={r.id} className="answer" style={{ fontSize: 13 }}><span className="dim mono" style={{ fontSize: 11 }}>{r.heading} · L{r.line}</span>{"\n"}{r.body}</div>)}
              <div className="dim mono" style={{ fontSize: 11 }}>{chunk.abs} · {chunk.fileChunks} chunks in file</div>
            </div>
          )}
          {ask && !chunk && (
            <div className="ask">
              <div className="row mono" style={{ fontSize: 11 }}><span className="label">ask</span><span className="muted">{ask.q}</span><span className="grow" />
                {ask.running ? <button className="btn" onClick={() => { abort.current?.abort(); setAsk((s) => (s ? { ...s, running: false } : s)); }}>stop</button> : ask.ms !== undefined && <span className="dim">{(ask.ms / 1000).toFixed(1)}s</span>}
              </div>
              {ask.steps.length > 0 && <div className="steps">{ask.steps.map((s, i) => <span key={i}>▸ {s}</span>)}</div>}
              {ask.answer && <div className="answer"><CiteText text={ask.answer} onCite={cite} />{ask.running && <span className="accent">▍</span>}</div>}
              {!ask.answer && ask.running && <div className="muted mono" style={{ fontSize: 12 }}>thinking…</div>}
              {ask.error && <div className="danger mono" style={{ fontSize: 12 }}>{ask.error}</div>}
            </div>
          )}
          {acts.length > 0 && <div className="group-title">Actions</div>}
          {acts.map((a) => row(`a:${a.label}`, <><span className="txt" style={{ color: "var(--text)" }}>{a.label}</span>{a.hint && <kbd>{a.hint}</kbd>}</>, a))}
          {mems.length > 0 && <div className="group-title">Memories</div>}
          {mems.map((h) => h.type === "memory" && row(h.id, <>
            <span className="id">{h.id}</span><span className="mono" style={{ fontSize: 11, color: kindColor(h.kind) }}>{h.kind}</span>
            <span className="txt">{h.body}</span><span className="meta">{h.project === "*" ? "global" : h.project}</span>
          </>, h))}
          {docs.length > 0 && <div className="group-title">Docs</div>}
          {docs.map((h) => h.type === "chunk" && row(h.id, <>
            <span className="id doc">{h.id}</span><span className="txt"><span style={{ color: "var(--text)" }}>{h.heading}</span> — {h.snip}</span><span className="meta">{h.project}/{h.path}:{h.line}</span>
          </>, h))}
          {q.trim() && !hits.length && !acts.length && !ask && <div className="empty">no keyword matches · ⏎ to ask</div>}
          {!q.trim() && !ask && mode === "ask" && <div className="empty">ask a question; the brain searches memories + docs and cites them</div>}
        </div>
      </div>
    </div>
  );
}
