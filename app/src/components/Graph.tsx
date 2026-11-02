import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GraphEdge, GraphNode, Kind, Memory } from "../types";
import { KINDS } from "../types";
import { useStore } from "../store";
import { C, ago, clip, hash01, hexA, kindColor, projectColor } from "../ui";

type EdgeType = GraphEdge["type"];
interface SimNode extends GraphNode { x: number; y: number; vx: number; vy: number; deg: number; r: number; m?: Memory }
const EDGE_STYLE: Record<EdgeType, { color: string; dash?: number[]; label: string }> = {
  supersedes: { color: C.accent, label: "supersedes" },
  link: { color: "#8A8A92", label: "link" },
  "same-key": { color: C.amber, dash: [3, 3], label: "same key" },
};
const TYPE_LABEL: Record<GraphNode["type"], string> = { memory: "memory", file: "file", commit: "commit", session: "session" };

/** Memory graph: force layout clustered by project, hover to inspect, click to pin, double-click to open. */
export function Graph({ project, onOpenMemory }: { project: string; onOpenMemory: (id: string) => void }) {
  const { api, fail, memories } = useStore();
  const [g, setG] = useState<{ nodes: GraphNode[]; edges: GraphEdge[] } | null>(null);
  const [kinds, setKinds] = useState<Set<Kind>>(new Set(KINDS));
  const [edgeTypes, setEdgeTypes] = useState<Set<EdgeType>>(new Set(["supersedes", "link", "same-key"]));
  const [showRefs, setShowRefs] = useState(true); // file / commit / session nodes
  const [hideLonely, setHideLonely] = useState(false);
  const [q, setQ] = useState("");
  const [hover, setHover] = useState<SimNode | null>(null);
  const [pinned, setPinned] = useState<SimNode | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const size = useRef({ w: 900, h: 600 });
  const cam = useRef({ x: 0, y: 0, k: 1 });
  const userCam = useRef(false); // auto-fit until the user pans or zooms
  const drag = useRef<{ x: number; y: number; cx: number; cy: number; moved: boolean; node: SimNode | null } | null>(null);

  useEffect(() => { setG(null); api.graph(project || undefined).then(setG).catch(fail); }, [api, project, fail]);
  const byId = useMemo(() => new Map(memories.map((m) => [m.id, m])), [memories]);

  // filtered graph + simulation state (positions persist across filter changes)
  const sim = useRef(new Map<string, SimNode>());
  const data = useMemo(() => {
    if (!g) return null;
    const ql = q.trim().toLowerCase();
    let nodes = g.nodes.filter((n) => (n.type === "memory" ? !n.kind || kinds.has(n.kind) : showRefs));
    const ids = new Set(nodes.map((n) => n.id));
    const edges = g.edges.filter((e) => edgeTypes.has(e.type) && ids.has(e.from) && ids.has(e.to));
    const deg = new Map<string, number>();
    for (const e of edges) { deg.set(e.from, (deg.get(e.from) ?? 0) + 1); deg.set(e.to, (deg.get(e.to) ?? 0) + 1); }
    if (hideLonely) nodes = nodes.filter((n) => deg.get(n.id));
    const projects = [...new Set(nodes.map((n) => n.project))];
    const out: SimNode[] = nodes.map((n) => {
      const prev = sim.current.get(n.id);
      const pi = projects.indexOf(n.project), a = (pi / Math.max(1, projects.length)) * Math.PI * 2;
      const cx = projects.length > 1 ? Math.cos(a) * 260 : 0, cy = projects.length > 1 ? Math.sin(a) * 200 : 0;
      const d = deg.get(n.id) ?? 0;
      const sn: SimNode = prev ? { ...prev, ...n, deg: d } : { ...n, x: cx + (hash01(n.id, 3) - 0.5) * 160, y: cy + (hash01(n.id, 4) - 0.5) * 160, vx: 0, vy: 0, deg: d, r: 0 };
      sn.r = (n.type === "memory" ? 4 : 3) + Math.sqrt(d) * 1.8;
      sn.m = byId.get(n.id);
      return sn;
    });
    sim.current = new Map(out.map((n) => [n.id, n]));
    const match = ql ? new Set(out.filter((n) => n.id.toLowerCase() === ql || n.label.toLowerCase().includes(ql) || n.m?.body.toLowerCase().includes(ql) || n.m?.key.toLowerCase().includes(ql)).map((n) => n.id)) : null;
    const adj = new Map<string, Set<string>>();
    for (const e of edges) { (adj.get(e.from) ?? adj.set(e.from, new Set()).get(e.from)!).add(e.to); (adj.get(e.to) ?? adj.set(e.to, new Set()).get(e.to)!).add(e.from); }
    return { nodes: out, edges, projects, match, adj };
  }, [g, kinds, edgeTypes, showRefs, hideLonely, q, byId]);

  const st = useRef({ data, hover, pinned, alpha: 1 });
  useEffect(() => { st.current.alpha = 1; }, [data]);
  st.current.data = data; st.current.hover = hover; st.current.pinned = pinned;

  useEffect(() => {
    const el = wrap.current, c = cv.current;
    if (!el || !c) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight, dpr = window.devicePixelRatio || 1;
      size.current = { w, h }; c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); c.style.width = w + "px"; c.style.height = h + "px";
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // simulation + render loop
  useEffect(() => {
    const c = cv.current!, ctx = c.getContext("2d")!;
    let raf = 0;
    const tick = () => {
      const s = st.current, d = s.data;
      if (!d || s.alpha < 0.002) return;
      const ns = d.nodes, a = s.alpha;
      const centers = new Map<string, [number, number]>();
      d.projects.forEach((p, i) => { const t = (i / Math.max(1, d.projects.length)) * Math.PI * 2; centers.set(p, d.projects.length > 1 ? [Math.cos(t) * 260, Math.sin(t) * 200] : [0, 0]); });
      for (let i = 0; i < ns.length; i++) {
        const p = ns[i];
        for (let j = i + 1; j < ns.length; j++) {
          const q = ns[j]; let dx = p.x - q.x, dy = p.y - q.y; let dd = dx * dx + dy * dy;
          if (dd > 40_000) continue;
          if (dd < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; dd = 1; }
          const f = (p.project === q.project ? 90 : 220) * a / dd;
          p.vx += dx * f; p.vy += dy * f; q.vx -= dx * f; q.vy -= dy * f;
        }
        const [cx, cy] = centers.get(p.project) ?? [0, 0];
        p.vx += (cx - p.x) * 0.03 * a; p.vy += (cy - p.y) * 0.03 * a;
      }
      const idx = new Map(ns.map((n) => [n.id, n]));
      for (const e of d.edges) {
        const p = idx.get(e.from), q = idx.get(e.to); if (!p || !q) continue;
        const dx = q.x - p.x, dy = q.y - p.y, dist = Math.hypot(dx, dy) || 1, f = ((dist - 30) / dist) * 0.08 * a;
        p.vx += dx * f; p.vy += dy * f; q.vx -= dx * f; q.vy -= dy * f;
      }
      for (const n of ns) { if (drag.current?.node === n) { n.vx = n.vy = 0; continue; } n.vx *= 0.6; n.vy *= 0.6; n.x += n.vx; n.y += n.vy; }
      s.alpha *= 0.985;
    };
    const fit = (d: NonNullable<typeof st.current.data>) => {
      if (userCam.current || !d.nodes.length) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of d.nodes) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y - 18); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y); }
      const { w, h } = size.current, k = cam.current;
      const nk = Math.min(2.5, Math.max(0.25, Math.min((w - 80) / Math.max(1, x1 - x0), (h - 80) / Math.max(1, y1 - y0))));
      const tx = -((x0 + x1) / 2) * nk, ty = -((y0 + y1) / 2) * nk;
      k.k += (nk - k.k) * 0.15; k.x += (tx - k.x) * 0.15; k.y += (ty - k.y) * 0.15;
    };
    const draw = () => {
      raf = requestAnimationFrame(draw);
      tick();
      const s = st.current, d = s.data;
      if (d) fit(d);
      const { w, h } = size.current, dpr = window.devicePixelRatio || 1, k = cam.current;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
      if (!d) return;
      ctx.translate(w / 2 + k.x, h / 2 + k.y); ctx.scale(k.k, k.k);
      const focus = s.hover ?? s.pinned;
      const near = focus ? new Set([focus.id, ...(d.adj.get(focus.id) ?? [])]) : null;
      const lit = (id: string) => (near ? near.has(id) : d.match ? d.match.has(id) : true);
      // project labels at cluster centroids
      ctx.font = "600 12px 'IBM Plex Mono', monospace"; ctx.textAlign = "center";
      for (const p of d.projects) {
        const ms = d.nodes.filter((n) => n.project === p); if (!ms.length) continue;
        const cx = ms.reduce((a, n) => a + n.x, 0) / ms.length, top = Math.min(...ms.map((n) => n.y));
        ctx.fillStyle = hexA(projectColor(p), 0.75); ctx.fillText(p === "*" ? "global" : p, cx, top - 14);
      }
      const idx = new Map(d.nodes.map((n) => [n.id, n]));
      for (const e of d.edges) {
        const p = idx.get(e.from), q = idx.get(e.to); if (!p || !q) continue;
        const on = lit(e.from) && lit(e.to), es = EDGE_STYLE[e.type];
        ctx.strokeStyle = hexA(es.color, on ? (near ? 0.85 : 0.4) : 0.06); ctx.lineWidth = (near && on ? 1.6 : 1) / Math.sqrt(k.k);
        ctx.setLineDash(es.dash ?? []); ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        if (e.type === "supersedes" && on) { // arrow: newer → older
          const ang = Math.atan2(q.y - p.y, q.x - p.x), tx = q.x - Math.cos(ang) * (q.r + 2), ty = q.y - Math.sin(ang) * (q.r + 2);
          ctx.setLineDash([]); ctx.fillStyle = hexA(es.color, near ? 0.9 : 0.5); ctx.beginPath();
          ctx.moveTo(tx, ty); ctx.lineTo(tx - Math.cos(ang - 0.45) * 6, ty - Math.sin(ang - 0.45) * 6); ctx.lineTo(tx - Math.cos(ang + 0.45) * 6, ty - Math.sin(ang + 0.45) * 6); ctx.fill();
        }
      }
      ctx.setLineDash([]);
      for (const n of d.nodes) {
        const on = lit(n.id), col = n.type === "memory" ? (n.kind ? kindColor(n.kind) : C.text2) : n.type === "file" ? C.blueLight : n.type === "commit" ? C.amber : C.cyan;
        ctx.globalAlpha = on ? 1 : 0.12;
        ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = on && (near || d.match) ? 10 : 0;
        ctx.beginPath();
        if (n.type === "memory") ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        else if (n.type === "file") ctx.rect(n.x - n.r, n.y - n.r, n.r * 2, n.r * 2);
        else if (n.type === "commit") { ctx.moveTo(n.x, n.y - n.r - 1); ctx.lineTo(n.x + n.r + 1, n.y); ctx.lineTo(n.x, n.y + n.r + 1); ctx.lineTo(n.x - n.r - 1, n.y); ctx.closePath(); }
        else { ctx.moveTo(n.x, n.y - n.r - 1); ctx.lineTo(n.x + n.r + 1, n.y + n.r); ctx.lineTo(n.x - n.r - 1, n.y + n.r); ctx.closePath(); }
        ctx.fill(); ctx.shadowBlur = 0;
        if (n === s.pinned || n === s.hover) { ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5 / k.k; ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 3, 0, Math.PI * 2); ctx.stroke(); }
        if (on && (near || k.k > 1.8 || n.deg >= 4)) {
          ctx.font = `${10 / Math.sqrt(k.k)}px 'IBM Plex Mono', monospace`; ctx.fillStyle = C.text2; ctx.textAlign = "left";
          ctx.fillText(n.type === "memory" ? n.id : clip(n.label, 24), n.x + n.r + 3, n.y + 3);
        }
        ctx.globalAlpha = 1;
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const pointer = useRef({ x: 0, y: 0 });
  const placeTip = (x: number, y: number) => {
    pointer.current = { x, y };
    const el = tip.current; if (!el) return;
    const { w, h } = size.current;
    el.style.left = Math.max(4, Math.min(w - el.offsetWidth - 6, x + 14)) + "px";
    el.style.top = Math.max(4, Math.min(h - el.offsetHeight - 6, y + 14)) + "px";
  };
  useLayoutEffect(() => { if (hover) placeTip(pointer.current.x, pointer.current.y); }, [hover]);
  const world = (e: { clientX: number; clientY: number }) => {
    const r = cv.current!.getBoundingClientRect(), k = cam.current, { w, h } = size.current;
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    return { sx, sy, x: (sx - w / 2 - k.x) / k.k, y: (sy - h / 2 - k.y) / k.k };
  };
  const pick = (x: number, y: number) => {
    let best: SimNode | null = null, bd = 10 / cam.current.k;
    for (const n of st.current.data?.nodes ?? []) { const d = Math.hypot(n.x - x, n.y - y) - n.r; if (d < bd) { bd = d; best = n; } }
    return best;
  };
  useEffect(() => {
    const c = cv.current; if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { sx, sy } = world(e), k = cam.current, { w, h } = size.current;
      const nk = Math.min(6, Math.max(0.25, k.k * Math.exp(-e.deltaY * 0.0015))), f = nk / k.k;
      k.x = sx - w / 2 - f * (sx - w / 2 - k.x); k.y = sy - h / 2 - f * (sy - h / 2 - k.y); k.k = nk;
      userCam.current = true;
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, []);

  const onDown = (e: React.PointerEvent) => {
    const p = world(e);
    drag.current = { x: e.clientX, y: e.clientY, cx: cam.current.x, cy: cam.current.y, moved: false, node: pick(p.x, p.y) };
  };
  const onMove = (e: React.PointerEvent) => {
    const p = world(e), d = drag.current;
    if (d) {
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) > 3) { d.moved = true; cv.current?.setPointerCapture(e.pointerId); }
      if (d.moved) {
        if (d.node) { d.node.x = p.x; d.node.y = p.y; st.current.alpha = Math.max(st.current.alpha, 0.3); }
        else { cam.current.x = d.cx + dx; cam.current.y = d.cy + dy; userCam.current = true; }
        return;
      }
    }
    const n = pick(p.x, p.y);
    if (n !== hover) setHover(n);
    placeTip(p.sx, p.sy);
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current; drag.current = null;
    if (d?.moved) return;
    const p = world(e), n = pick(p.x, p.y);
    setPinned(n && n !== pinned ? n : null);
  };
  const resetCam = () => { userCam.current = false; st.current.alpha = Math.max(st.current.alpha, 0.2); };

  const toggle = <T,>(s: Set<T>, v: T, set: (x: Set<T>) => void) => { const n = new Set(s); if (n.has(v)) n.delete(v); else n.add(v); set(n); };
  const stats = useMemo(() => {
    if (!data) return null;
    const byType = new Map<string, number>(), byKind = new Map<string, number>();
    for (const n of data.nodes) { byType.set(n.type, (byType.get(n.type) ?? 0) + 1); if (n.kind) byKind.set(n.kind, (byKind.get(n.kind) ?? 0) + 1); }
    const edgeBy = new Map<string, number>();
    for (const e of data.edges) edgeBy.set(e.type, (edgeBy.get(e.type) ?? 0) + 1);
    const hubs = [...data.nodes].sort((a, b) => b.deg - a.deg).filter((n) => n.deg > 0).slice(0, 8);
    const lonely = data.nodes.filter((n) => !n.deg).length;
    return { byType, byKind, edgeBy, hubs, lonely };
  }, [data]);
  const focus = pinned ?? null;
  const neighbors = focus && data ? [...(data.adj.get(focus.id) ?? [])].map((id) => sim.current.get(id)).filter(Boolean) as SimNode[] : [];
  const edgeTo = (a: string, b: string) => data?.edges.find((e) => (e.from === a && e.to === b) || (e.from === b && e.to === a));

  return (
    <div className="page graph-page">
      <div className="row wrap graph-bar">
        <span className="mono" style={{ font: "600 12px var(--mono)" }}>GRAPH</span>
        <span className="muted mono" style={{ fontSize: 12 }}>{data ? `${data.nodes.length} nodes · ${data.edges.length} edges` : "loading…"} · {project || "all projects"}</span>
        <span className="grow" />
        <input className="field" style={{ width: 200 }} placeholder="highlight: id, key, text…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn" onClick={resetCam}>reset view</button>
        <button className="btn" onClick={() => { st.current.alpha = 1; for (const n of sim.current.values()) { n.x += (Math.random() - 0.5) * 80; n.y += (Math.random() - 0.5) * 80; } }}>re-layout</button>
      </div>
      <div className="row wrap" style={{ gap: 6 }}>
        {KINDS.map((k) => <button key={k} className="chip" aria-pressed={kinds.has(k)} onClick={() => toggle(kinds, k, setKinds)}><span className="sw" style={{ background: kindColor(k) }} />{k} <span className="dim">{stats?.byKind.get(k) ?? 0}</span></button>)}
        <span className="sep" />
        {(Object.keys(EDGE_STYLE) as EdgeType[]).map((t) => <button key={t} className="chip" aria-pressed={edgeTypes.has(t)} onClick={() => toggle(edgeTypes, t, setEdgeTypes)}>
          <span className="eline" style={{ borderTopColor: EDGE_STYLE[t].color, borderTopStyle: EDGE_STYLE[t].dash ? "dashed" : "solid" }} />{EDGE_STYLE[t].label} <span className="dim">{stats?.edgeBy.get(t) ?? 0}</span></button>)}
        <span className="sep" />
        <button className="chip" aria-pressed={showRefs} onClick={() => setShowRefs((x) => !x)}>files · commits · sessions</button>
        <button className="chip" aria-pressed={hideLonely} onClick={() => setHideLonely((x) => !x)}>hide unlinked {stats ? <span className="dim">{stats.lonely}</span> : null}</button>
      </div>
      <div className="graph-split">
        <div className="panel graph-canvas" ref={wrap}>
          <canvas ref={cv} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => setHover(null)}
            onDoubleClick={(e) => { const p = world(e), n = pick(p.x, p.y); if (n?.type === "memory") onOpenMemory(n.id); }}
            style={{ cursor: hover ? "pointer" : "grab" }} role="img" aria-label="Memory graph" />
          {hover && <div ref={tip} className="rtip" style={{ "--c": hover.kind ? kindColor(hover.kind) : C.blue } as React.CSSProperties}><NodeTip n={hover} /></div>}
          {!data?.nodes.length && g && <div className="empty" style={{ position: "absolute", inset: 0, paddingTop: "30%" }}>no nodes match the filters</div>}
          <div className="graph-legend mono">
            <span><i className="lg circle" />memory</span><span><i className="lg square" />file</span><span><i className="lg diamond" />commit</span><span><i className="lg tri" />session</span>
            <span className="dim">size = connections · drag node · scroll zoom · click pin · dbl-click open</span>
          </div>
        </div>
        <aside className="panel graph-side">
          {focus ? (
            <div className="col" style={{ gap: 10 }}>
              <div className="row"><span className="label">pinned</span><span className="grow" /><button className="btn" onClick={() => setPinned(null)}>unpin</button></div>
              <NodeTip n={focus} full />
              {focus.type === "memory" && <button className="btn accent" onClick={() => onOpenMemory(focus.id)}>Open in inspector</button>}
              <div className="label">connections · {neighbors.length}</div>
              <div className="col" style={{ gap: 2 }}>
                {neighbors.map((n) => { const e = edgeTo(focus.id, n.id); return (
                  <button key={n.id} className="nb" onClick={() => setPinned(n)} onMouseEnter={() => setHover(n)} onMouseLeave={() => setHover(null)}>
                    <span className="sw" style={{ background: n.kind ? kindColor(n.kind) : C.blueLight }} />
                    <span className="mono" style={{ color: n.kind ? kindColor(n.kind) : C.blueLight }}>{n.type === "memory" ? n.id : TYPE_LABEL[n.type]}</span>
                    <span className="clip grow">{n.m ? n.m.body : n.label}</span>
                    {e && <span className="dim">{EDGE_STYLE[e.type].label}</span>}
                  </button>
                ); })}
              </div>
            </div>
          ) : stats && (
            <div className="col" style={{ gap: 12 }}>
              <div className="label">most connected</div>
              <div className="col" style={{ gap: 2 }}>
                {stats.hubs.map((n) => (
                  <button key={n.id} className="nb" onClick={() => setPinned(n)} onMouseEnter={() => setHover(n)} onMouseLeave={() => setHover(null)}>
                    <span className="sw" style={{ background: n.kind ? kindColor(n.kind) : C.blueLight }} />
                    <span className="mono">{n.type === "memory" ? n.id : TYPE_LABEL[n.type]}</span><span className="clip grow">{n.m?.body ?? n.label}</span><span className="dim">{n.deg}</span>
                  </button>
                ))}
                {!stats.hubs.length && <span className="dim">no links yet — link memories with ⇧L</span>}
              </div>
              <div className="label">nodes</div>
              <div className="kv">{[...stats.byType].flatMap(([t, n]) => [<span key={t}>{t}</span>, <span key={t + "n"}>{n}</span>])}<span>unlinked</span><span>{stats.lonely}</span></div>
              <div className="dim" style={{ fontSize: 12, lineHeight: 1.5 }}>Hover any node to light up its neighbours. Click to pin it here and walk the graph.</div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function NodeTip({ n, full }: { n: SimNode; full?: boolean }) {
  const m = n.m;
  if (n.type !== "memory") return <><div className="t1">{TYPE_LABEL[n.type]}</div><div className="tb mono">{n.label}</div><div className="t2">{n.project} · {n.deg} connection{n.deg === 1 ? "" : "s"}</div></>;
  return <>
    <div className="t1" style={{ color: n.kind ? kindColor(n.kind) : undefined }}>{n.id} · {n.kind}{m?.key ? `:${m.key}` : ""}</div>
    <div className="t2">{n.project === "*" ? "global" : n.project}{m?.area ? `/${m.area}` : ""}{m ? ` · ${ago(m.updated)} ago` : ""} · {n.deg} connection{n.deg === 1 ? "" : "s"}{m?.status && m.status !== "active" ? ` · ${m.status}` : ""}</div>
    <div className="tb">{clip(m?.body ?? n.label, full ? 900 : 300)}</div>
    {m?.tags.length ? <div className="t2">#{m.tags.join(" #")}</div> : null}
    {full && m?.links.length ? <div className="t2">links: {m.links.join(" · ")}</div> : null}
  </>;
}
