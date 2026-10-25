import { useEffect, useMemo, useRef, useState } from "react";
import type { Kind, Memory, MemoryWithChain } from "../types";
import { C, RINGS, clip, hash01, ringOf } from "../ui";
import { MemoryCard } from "./MemoryCard";

export interface RadarView { zoom: number; panX: number; panY: number; rot: number; paused: boolean; focus: number | null; kind: Kind | null }
export const RADAR_RESET: RadarView = { zoom: 1, panX: 0, panY: 0, rot: 0, paused: false, focus: null, kind: null };

export interface Placed { m: Memory; x: number; y: number; r: number; sector: number }

const CX = 300, CY = 300, R = 280, GLOBAL_R = 58;
const polar = (a: number, r: number) => [CX + Math.cos(a) * r, CY + Math.sin(a) * r] as const;

/** Sector = project (largest first, max 8), ring = kind, angle/radius = stable hash of the id. */
export function layout(memories: Memory[], rot: number) {
  const counts = new Map<string, number>();
  for (const m of memories) if (m.project !== "*") counts.set(m.project, (counts.get(m.project) ?? 0) + 1);
  const sectors = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([name, n]) => ({ name, n }));
  const span = (2 * Math.PI) / Math.max(sectors.length, 1);
  const start = -Math.PI / 2 + rot;
  const now = Date.now();
  const placed: Placed[] = [];
  for (const m of memories) {
    const ageDays = (now - Date.parse(m.updated)) / 86_400_000;
    const r = 2.2 + 1.6 * Math.max(0, 1 - ageDays / 14);
    const h1 = hash01(m.id, 1), h2 = hash01(m.id, 2);
    if (m.project === "*") {
      const [x, y] = polar(h1 * 2 * Math.PI, 10 + h2 * (GLOBAL_R - 14));
      placed.push({ m, x, y, r, sector: -1 });
      continue;
    }
    const s = sectors.findIndex((x) => x.name === m.project);
    if (s < 0) continue;
    const ring = ringOf(m.kind);
    const pad = Math.min(0.08, span * 0.08);
    const [x, y] = polar(start + s * span + pad + h1 * (span - 2 * pad), ring.r0 + 4 + h2 * (ring.r1 - ring.r0 - 8));
    placed.push({ m, x, y, r, sector: s });
  }
  placed.sort((a, b) => a.m.updated.localeCompare(b.m.updated)); // newest drawn last (on top)
  return { sectors, placed, span, start };
}

export function Radar(props: {
  memories: Memory[];
  view: RadarView;
  setView: (f: (v: RadarView) => RadarView) => void;
  big: boolean;
  onToggleBig: () => void;
  selected: string | null;
  detail: MemoryWithChain | null;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  const { memories, view, setView, big, selected } = props;
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean; px: number; py: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const { sectors, placed, span, start } = useMemo(() => layout(memories, view.rot), [memories, view.rot]);
  const sel = placed.find((p) => p.m.id === selected);

  const toSvg = (cx: number, cy: number) => {
    const rect = svgRef.current!.getBoundingClientRect();
    return [((cx - rect.left) / rect.width) * 600, ((cy - rect.top) / rect.height) * 600] as const;
  };

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const [sx, sy] = toSvg(e.clientX, e.clientY);
      setView((v) => {
        const z = Math.min(8, Math.max(0.6, v.zoom * Math.exp(-e.deltaY * 0.0015)));
        const px = CX + (sx - CX - v.panX) / v.zoom, py = CY + (sy - CY - v.panY) / v.zoom;
        return { ...v, zoom: z, panX: sx - CX - z * (px - CX), panY: sy - CY - z * (py - CY) };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [setView]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, moved: false, px: view.panX, py: view.panY };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    if (!d.moved) { d.moved = true; setDragging(true); svgRef.current?.setPointerCapture(e.pointerId); }
    const k = 600 / svgRef.current!.getBoundingClientRect().width;
    setView((v) => ({ ...v, panX: d.px + dx * k, panY: d.py + dy * k }));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setDragging(false);
    if (d?.moved) return;
    const id = (e.target as Element).getAttribute?.("data-id");
    if (id) props.onSelect(id);
  };

  const z = view.zoom;
  const dotScale = 1 / Math.sqrt(z);
  const kindCounts = RINGS.map((r) => memories.filter((m) => r.kinds.includes(m.kind)).length);
  const visible = (p: Placed) => !view.kind || ringOf(view.kind) === ringOf(p.m.kind);
  const dimmed = (p: Placed) => view.focus !== null && p.sector !== view.focus;
  const label = (i: number, name: string) => {
    const [x, y] = polar(start + (i + 0.5) * span, 292);
    const half = name.length * 4;
    return { x: Math.min(596 - half, Math.max(4 + half, x)), y: Math.min(590, Math.max(16, y + 4)) };
  };
  const sweepWedge = (a0: number, a1: number) => {
    const [x0, y0] = polar(a0, R), [x1, y1] = polar(a1, R);
    return `M${CX} ${CY} L${x0} ${y0} A${R} ${R} 0 0 1 ${x1} ${y1} Z`;
  };

  return (
    <section className="panel radar" style={{ flex: big ? "1 1 100%" : "1 1 380px" }} aria-label="Radar">
      <div className="panel-head">
        <span>RADAR</span>
        <span className="sub">{memories.length}{big ? " · sector = project · ring = kind" : ""}{view.kind ? ` · ${view.kind}` : ""}{view.paused ? " · paused" : ""}</span>
        <span className="grow" />
        {(z !== 1 || view.panX || view.panY || view.rot) ? <button className="btn" onClick={() => setView((v) => ({ ...v, zoom: 1, panX: 0, panY: 0, rot: 0 }))}>reset <span className="muted">0</span></button> : null}
        <button className="btn big solid" aria-pressed={big} onClick={props.onToggleBig}>{big ? "⤡ Collapse" : "⤢ Enlarge"} <span className="muted">R</span></button>
      </div>
      <div className="radar-body">
        <svg
          ref={svgRef}
          viewBox="0 0 600 600"
          style={{ maxWidth: big ? 720 : 380 }}
          className={dragging ? "dragging" : ""}
          role="img"
          aria-label={`Radar of ${memories.length} memories`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onDoubleClick={(e) => { const id = (e.target as Element).getAttribute?.("data-id"); if (id) props.onOpen(id); }}
        >
          <g transform={`translate(${CX + view.panX} ${CY + view.panY}) scale(${z}) translate(${-CX} ${-CY})`}>
            <g fill="none" stroke={C.grid} strokeWidth={1} vectorEffect="non-scaling-stroke">
              {[GLOBAL_R + 12, ...RINGS.map((r) => r.r1)].map((r) => <circle key={r} cx={CX} cy={CY} r={r} vectorEffect="non-scaling-stroke" />)}
              {sectors.length > 1 && sectors.map((_, i) => { const [x, y] = polar(start + i * span, R); return <line key={i} x1={CX} y1={CY} x2={x} y2={y} vectorEffect="non-scaling-stroke" />; })}
            </g>
            {view.focus !== null && sectors[view.focus] && <path d={sweepWedge(start + view.focus * span, start + (view.focus + 1) * span)} fill={C.accent} opacity={0.04} />}
            <g className={`sweep${view.paused ? " paused" : ""}`}>
              <path d={sweepWedge(-Math.PI / 2, -Math.PI / 4)} fill={C.accent} opacity={0.03} />
              <path d={sweepWedge(-Math.PI / 4, 0)} fill={C.accent} opacity={0.07} />
              <line x1={CX} y1={CY} x2={CX + R} y2={CY} stroke={C.accent} strokeWidth={1.2} opacity={0.7} vectorEffect="non-scaling-stroke" />
            </g>
            <g className="dots">
              {placed.map((p) => visible(p) && (
                <circle key={p.m.id} data-id={p.m.id} cx={p.x} cy={p.y} r={p.r * dotScale} fill={ringOf(p.m.kind).color} opacity={dimmed(p) ? 0.18 : 1}>
                  <title>{`${p.m.id} · ${p.m.kind} · ${p.m.project}\n${clip(p.m.body, 140)}`}</title>
                </circle>
              ))}
            </g>
            {sel && <circle cx={sel.x} cy={sel.y} r={8 * dotScale} fill="none" stroke={C.text} strokeWidth={1.5} vectorEffect="non-scaling-stroke" pointerEvents="none" />}
            <g fontFamily="IBM Plex Mono, monospace" fontSize={13 / Math.sqrt(z)} fill={C.muted} pointerEvents="none">
              {sectors.map((s, i) => { const l = label(i, s.name); return <text key={s.name} x={l.x} y={l.y} textAnchor="middle" fill={view.focus === i ? C.accent : C.muted}>{s.name}</text>; })}
            </g>
            <g fontFamily="IBM Plex Mono, monospace" fontSize={9 / Math.sqrt(z)} fill={C.dim} pointerEvents="none">
              {RINGS.map((r) => <text key={r.label} x={CX + 4} y={CY - r.r0 - 4}>{r.label === "pref + ref" ? "ref" : r.label}</text>)}
            </g>
          </g>
        </svg>

        {big && (
          <div className="legend">
            <div>
              <div className="muted" style={{ marginBottom: 8 }}>KINDS · F</div>
              <div className="col" style={{ gap: 6 }}>
                {RINGS.map((r, i) => (
                  <div key={r.label} className={`k${view.kind && ringOf(view.kind) !== r ? " off" : ""}`} onClick={() => setView((v) => ({ ...v, kind: v.kind && ringOf(v.kind) === r ? null : r.kinds[0] }))}>
                    <span className="sw" style={{ background: r.color }} /><span className="grow">{r.label}</span><span className="muted">{kindCounts[i]}</span>
                  </div>
                ))}
              </div>
            </div>
            <div>
              <div className="muted" style={{ marginBottom: 8 }}>FOCUS SECTOR · ⌥1–{Math.min(sectors.length, 9)}</div>
              <div className="row wrap" style={{ gap: 6 }}>
                {sectors.map((s, i) => (
                  <button key={s.name} className="chip" aria-pressed={view.focus === i} onClick={() => setView((v) => ({ ...v, focus: v.focus === i ? null : i }))}>{s.name} {s.n}</button>
                ))}
              </div>
            </div>
            {props.detail ? <MemoryCard m={props.detail} /> : <div className="memcard muted">no memory selected · J/K to step</div>}
            <div className="muted">scroll zoom · drag pan · J/K step · ⏎ open · Esc collapse</div>
          </div>
        )}
      </div>
      {!big && sel && (
        <div className="mono" style={{ padding: "0 12px 10px", fontSize: 11, color: C.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", cursor: "pointer" }} onClick={() => props.onOpen(sel.m.id)}>
          <span className="accent">{sel.m.id}</span> · {sel.m.kind} · {sel.m.project === "*" ? "global" : sel.m.project} — <span style={{ color: C.text2 }}>{sel.m.body}</span>
        </div>
      )}
    </section>
  );
}

/** Memories in J/K order for the current view: focused sector + kind filter, newest first. */
export function stepOrder(memories: Memory[], view: RadarView): Memory[] {
  const { sectors } = layout(memories, view.rot);
  const focusName = view.focus !== null ? sectors[view.focus]?.name : null;
  return memories
    .filter((m) => (!focusName || m.project === focusName) && (!view.kind || ringOf(view.kind) === ringOf(m.kind)))
    .sort((a, b) => b.updated.localeCompare(a.updated));
}
