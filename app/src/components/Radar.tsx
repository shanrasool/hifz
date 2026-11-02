import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentInfo, Alert, Kind, LiveSession, Memory, MemoryWithChain } from "../types";
import { C, RINGS, STATE_META, agentHue, ago, clip, hash01, hexA, kindColor, projectColor, ringOf } from "../ui";
import { liveName, liveState, liveWhere } from "./AgentCards";
import { MemoryCard } from "./MemoryCard";

export interface RadarView { zoom: number; panX: number; panY: number; rot: number; paused: boolean; focus: number | null; kind: Kind | null }
export const RADAR_RESET: RadarView = { zoom: 1, panX: 0, panY: 0, rot: 0, paused: false, focus: null, kind: null };

const TAU = Math.PI * 2;
const MAX_SECTORS = 9;
// ring radius (fraction of R) per kind band, inner → outer; global memories orbit the hub
const RING_RF: Record<string, number> = { decision: 0.27, fact: 0.41, status: 0.55, todo: 0.68, "pref + ref": 0.81 };
const ringRf = (k: Kind) => RING_RF[ringOf(k).label];
const HUB_RF = 0.13, ORBIT_RF = 0.94, EDGE_RF = 0.9;

export interface Sector { name: string; n: number; members: Set<string>; a0: number; a1: number; color: string; areas: { area: string; a0: number; a1: number }[] }
interface Node { m: Memory; ang: number; rf: number; sector: number; area: string; recent: boolean }
interface Blip { l: LiveSession; agent: AgentInfo; ang: number; rf: number; n: number; sector: number }

/** Sectors = projects (sized by √count, max 9, rest grouped as "other"), sub-arcs = areas, ring = kind. */
export function layout(memories: Memory[], rot: number) {
  const counts = new Map<string, number>();
  for (const m of memories) if (m.project !== "*") counts.set(m.project, (counts.get(m.project) ?? 0) + 1);
  let groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, n]) => ({ name, n, members: new Set([name]) }));
  if (groups.length > MAX_SECTORS) {
    const rest = groups.slice(MAX_SECTORS - 1);
    groups = [...groups.slice(0, MAX_SECTORS - 1), { name: `other (${rest.length})`, n: rest.reduce((s, g) => s + g.n, 0), members: new Set(rest.map((g) => g.name)) }];
  }
  const weights = groups.map((g) => Math.sqrt(g.n) + 1.2);
  const tot = weights.reduce((a, b) => a + b, 0) || 1;
  let a = -Math.PI / 2 + rot;
  const sectors: Sector[] = [];
  const nodes: Node[] = [];
  const now = Date.now();
  groups.forEach((g, i) => {
    const span = (weights[i] / tot) * TAU;
    const pad = Math.min(0.035, span * 0.06);
    const s0 = a + pad, s1 = a + span - pad;
    const pm = memories.filter((m) => g.members.has(m.project));
    const areas = [...new Set(pm.map((m) => m.area || ""))].sort((x, y) => (x === "" ? -1 : y === "" ? 1 : x.localeCompare(y)));
    const aw = areas.map((ar) => pm.filter((m) => (m.area || "") === ar).length + 0.6);
    const awt = aw.reduce((x, y) => x + y, 0) || 1;
    const sec: Sector = { name: g.name, n: g.n, members: g.members, a0: a, a1: a + span, color: projectColor(g.name), areas: [] };
    let b = s0;
    areas.forEach((ar, j) => {
      const sp = (aw[j] / awt) * (s1 - s0), b0 = b + 0.008, b1 = b + sp - 0.008;
      sec.areas.push({ area: ar, a0: b0, a1: b1 });
      const am = pm.filter((m) => (m.area || "") === ar);
      for (const r of RINGS) {
        const gr = am.filter((m) => r.kinds.includes(m.kind)).sort((x, y) => x.id.localeCompare(y.id));
        gr.forEach((m, k) => {
          const ang = b0 + ((k + 0.5) / gr.length) * (b1 - b0) + (hash01(m.id, 1) - 0.5) * 0.012;
          const rf = ringRf(m.kind) + (hash01(m.id, 2) - 0.5) * 0.06 + (gr.length > 14 ? ((k % 3) - 1) * 0.025 : 0);
          nodes.push({ m, ang, rf, sector: i, area: ar, recent: now - Date.parse(m.updated) < 86_400_000 });
        });
      }
      b += sp;
    });
    sectors.push(sec);
    a += span;
  });
  for (const m of memories) if (m.project === "*") {
    nodes.push({ m, ang: hash01(m.id, 1) * TAU, rf: 0.04 + hash01(m.id, 2) * (HUB_RF - 0.055), sector: -1, area: "", recent: now - Date.parse(m.updated) < 86_400_000 });
  }
  return { sectors, nodes };
}

function blipsOf(agents: AgentInfo[], sectors: Sector[]): Blip[] {
  const slot = new Map<string, number>();
  let hub = 0;
  const all = agents.flatMap((a) => a.live.filter((l) => l.sessionId || l.lastPrompt || l.runId).map((l) => ({ a, l })));
  const unscoped = all.filter(({ l }) => !sectors.some((s) => s.members.has(l.scope.project))).length;
  return all.map(({ a, l }) => {
    const si = sectors.findIndex((s) => s.members.has(l.scope.project));
    if (si < 0) return { l, agent: a, ang: Math.PI / 4 + (hub++ / Math.max(1, unscoped)) * TAU, rf: HUB_RF + 0.04, n: 0, sector: -1 };
    const sec = sectors[si];
    const ar = sec.areas.find((x) => x.area === (l.scope.area || ""));
    const k = `${si}/${ar?.area ?? ""}`;
    const n = slot.get(k) ?? 0;
    slot.set(k, n + 1);
    const base = ar ? (ar.a0 + ar.a1) / 2 : (sec.a0 + sec.a1) / 2;
    return { l, agent: a, ang: base + (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 0.09, rf: ORBIT_RF, n, sector: si };
  });
}

const sprites = new Map<string, HTMLCanvasElement>();
function sprite(c: string) {
  let s = sprites.get(c);
  if (s) return s;
  s = document.createElement("canvas");
  s.width = s.height = 64;
  const x = s.getContext("2d")!;
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, "#fff"); g.addColorStop(0.14, c); g.addColorStop(0.34, hexA(c, 0.35)); g.addColorStop(1, hexA(c, 0));
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  sprites.set(c, s);
  return s;
}

type Hover = { type: "node"; n: Node } | { type: "blip"; b: Blip } | { type: "sector"; i: number } | null;

export function Radar(props: {
  memories: Memory[];
  agents: AgentInfo[];
  alerts: Alert[];
  view: RadarView;
  setView: (f: (v: RadarView) => RadarView) => void;
  big: boolean;
  onToggleBig: () => void;
  selected: string | null;
  detail: MemoryWithChain | null;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onAgent: (a: AgentInfo, l: LiveSession) => void;
}) {
  const { memories, view, setView, big, selected } = props;
  const wrap = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const size = useRef({ w: 400, h: 380 });
  const [hover, setHover] = useState<Hover>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean; px: number; py: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const lay = useMemo(() => layout(memories, view.rot), [memories, view.rot]);
  const blips = useMemo(() => blipsOf(props.agents, lay.sectors), [props.agents, lay.sectors]);
  const stuckPids = useMemo(() => new Set(props.alerts.filter((a) => a.severity === "warn").map((a) => a.pid)), [props.alerts]);

  // everything the draw loop reads lives in one ref, so a re-render never restarts the animation
  const st = useRef({ lay, blips, view, selected, hover, stuckPids, hits: null as Set<string> | null });
  st.current = { lay, blips, view, selected, hover, stuckPids, hits: null };

  const geom = () => {
    const { w, h } = size.current;
    return { CX: w / 2, CY: h / 2, R: Math.max(60, Math.min(w, h) / 2 - 40) };
  };
  const toScreen = (ang: number, rf: number) => {
    const { CX, CY, R } = geom(), v = st.current.view;
    return [CX + v.panX + v.zoom * Math.cos(ang) * rf * R, CY + v.panY + v.zoom * Math.sin(ang) * rf * R] as const;
  };

  useEffect(() => {
    const el = wrap.current, c = cv.current;
    if (!el || !c) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight, dpr = window.devicePixelRatio || 1;
      size.current = { w, h };
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      c.style.width = w + "px"; c.style.height = h + "px";
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---------- draw ----------
  useEffect(() => {
    const c = cv.current!;
    const g = c.getContext("2d")!;
    let raf = 0, sweep = 0, last = performance.now();
    const visible = (n: Node) => { const v = st.current.view; return !v.kind || ringOf(v.kind) === ringOf(n.m.kind); };
    const arcText = (txt: string, a: number, r: number, max: number, color: string, CX: number, CY: number) => {
      if (max < 16) return;
      let s = txt;
      while (s.length > 2 && g.measureText(s).width > max) s = s.slice(0, -2) + "…";
      if (g.measureText(s).width > max) return;
      const norm = ((a % TAU) + TAU) % TAU, flip = norm > 0 && norm < Math.PI;
      g.save(); g.translate(CX + Math.cos(a) * r, CY + Math.sin(a) * r); g.rotate(a + (flip ? -Math.PI / 2 : Math.PI / 2));
      g.fillStyle = color; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(s, 0, 0); g.restore();
    };
    const frame = (t: number) => {
      raf = requestAnimationFrame(frame);
      const dt = t - last; last = t;
      const { lay, blips, view: v, selected, hover, stuckPids } = st.current;
      if (!v.paused) sweep = (sweep + dt * 0.00075) % TAU;
      const dpr = window.devicePixelRatio || 1;
      const { w, h } = size.current;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      const { CX: cx0, CY: cy0, R: R0 } = geom();
      const CX = cx0 + v.panX, CY = cy0 + v.panY, R = R0 * v.zoom;
      const P = (a: number, rf: number) => [CX + Math.cos(a) * rf * R, CY + Math.sin(a) * rf * R] as const;

      const bg = g.createRadialGradient(CX, CY, 0, CX, CY, R * 1.05);
      bg.addColorStop(0, hexA(C.accent, 0.06)); bg.addColorStop(0.7, hexA(C.accent, 0.015)); bg.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = bg; g.beginPath(); g.arc(CX, CY, R * 1.02, 0, TAU); g.fill();

      // sectors · area ticks · labels
      lay.sectors.forEach((s, i) => {
        const foc = v.focus === i, hov = hover?.type === "sector" && hover.i === i;
        const dim = v.focus !== null && !foc;
        g.fillStyle = hexA(s.color, foc ? 0.085 : hov ? 0.06 : 0.022);
        g.beginPath(); g.moveTo(CX, CY); g.arc(CX, CY, R * EDGE_RF, s.a0, s.a1); g.closePath(); g.fill();
        if (lay.sectors.length > 1) { g.strokeStyle = hexA(s.color, 0.3); g.lineWidth = 1; g.beginPath(); g.moveTo(...P(s.a0, HUB_RF + 0.01)); g.lineTo(...P(s.a0, 1)); g.stroke(); }
        g.strokeStyle = hexA(s.color, dim ? 0.25 : foc ? 0.95 : 0.6); g.lineWidth = foc ? 3 : 2;
        g.shadowColor = s.color; g.shadowBlur = dim ? 0 : 8;
        g.beginPath(); g.arc(CX, CY, R * EDGE_RF, s.a0 + 0.015, s.a1 - 0.015); g.stroke(); g.shadowBlur = 0;
        g.font = "9px 'IBM Plex Mono', monospace";
        for (const ar of s.areas) {
          if (s.areas.length > 1) { g.strokeStyle = hexA(s.color, 0.35); g.lineWidth = 1; g.beginPath(); g.moveTo(...P(ar.a0, EDGE_RF - 0.02)); g.lineTo(...P(ar.a0, EDGE_RF + 0.02)); g.stroke(); }
          if (R > 170) arcText(ar.area || "·root", (ar.a0 + ar.a1) / 2, R * (EDGE_RF - 0.035), (ar.a1 - ar.a0) * R * (EDGE_RF - 0.035) - 6, hexA(s.color, dim ? 0.3 : 0.7), CX, CY);
        }
        g.font = "600 11px 'IBM Plex Mono', monospace";
        arcText(s.name.toUpperCase(), (s.a0 + s.a1) / 2, R + 14, (s.a1 - s.a0) * (R + 14), dim ? hexA(s.color, 0.35) : s.color, CX, CY);
      });

      // kind rings
      g.font = "9px 'IBM Plex Mono', monospace"; g.textAlign = "right"; g.textBaseline = "middle";
      for (const r of RINGS) {
        const rr = RING_RF[r.label] * R, on = !v.kind || ringOf(v.kind) === r;
        g.strokeStyle = hexA(r.color, on ? 0.16 : 0.05); g.lineWidth = 1; g.setLineDash([2, 4]);
        g.beginPath(); g.arc(CX, CY, rr, 0, TAU); g.stroke(); g.setLineDash([]);
        g.fillStyle = hexA(r.color, on ? 0.65 : 0.2); g.fillText(r.label === "pref + ref" ? "pref/ref" : r.label, CX - 5, CY - rr);
      }

      // web: hub → area → nodes, outward through the rings
      g.lineWidth = 0.6;
      lay.sectors.forEach((s, i) => {
        if (v.focus !== null && v.focus !== i) return;
        for (const ar of s.areas) {
          const ns = lay.nodes.filter((n) => n.sector === i && n.area === ar.area && visible(n)).sort((x, y) => x.rf - y.rf || x.ang - y.ang);
          if (!ns.length) continue;
          g.strokeStyle = hexA(s.color, 0.11); g.beginPath(); g.moveTo(...P((ar.a0 + ar.a1) / 2, HUB_RF));
          for (const n of ns) g.lineTo(...P(n.ang, n.rf));
          g.stroke();
        }
      });

      // working / hovered agents beam into the memories of the area they work in
      for (const b of blips) {
        const foc = hover?.type === "blip" && hover.b === b;
        const ls = liveState(b.l);
        if (b.sector < 0 || !(foc || ls === "working" || ls === "stuck")) continue;
        const hue = stuckPids.has(b.l.pid) ? C.danger : agentHue(b.agent.id);
        g.strokeStyle = hexA(hue, foc ? 0.32 : 0.08); g.lineWidth = 0.8;
        const [bx, by] = P(b.ang, b.rf);
        for (const n of lay.nodes) if (n.sector === b.sector && (!b.l.scope.area || n.area === b.l.scope.area || n.area === "") && visible(n)) {
          const [nx, ny] = P(n.ang, n.rf); g.beginPath(); g.moveTo(bx, by); g.lineTo(nx, ny); g.stroke();
        }
      }

      // sweep
      const sw = 0.75;
      if ((g as any).createConicGradient) {
        const cg = (g as any).createConicGradient(sweep - sw, CX, CY) as CanvasGradient;
        cg.addColorStop(0, hexA(C.accent, 0)); cg.addColorStop(sw / TAU, hexA(C.accent, 0.16)); cg.addColorStop(sw / TAU + 0.0001, hexA(C.accent, 0));
        g.fillStyle = cg; g.beginPath(); g.moveTo(CX, CY); g.arc(CX, CY, R * EDGE_RF, sweep - sw, sweep); g.closePath(); g.fill();
      }
      g.strokeStyle = hexA(C.accent, 0.75); g.lineWidth = 1.4; g.shadowColor = C.accent; g.shadowBlur = 10;
      g.beginPath(); g.moveTo(CX, CY); g.lineTo(...P(sweep, EDGE_RF)); g.stroke(); g.shadowBlur = 0;

      // memories: glow, flare as the sweep passes
      const zs = Math.min(1.8, Math.sqrt(v.zoom));
      for (const n of lay.nodes) {
        const vis = visible(n) && (v.focus === null || n.sector === v.focus || n.sector === -1);
        const a = ((n.ang % TAU) + TAU) % TAU;
        const flash = v.paused ? 0 : Math.exp(-((sweep - a + TAU) % TAU) * 2.4);
        const hov = hover?.type === "node" && hover.n === n;
        const alpha = vis ? 0.5 + 0.5 * flash : 0.07;
        const col = kindColor(n.m.kind), sz = (hov ? 13 : 8 + flash * 5) * zs;
        const [x, y] = P(n.ang, n.rf);
        g.globalAlpha = hov ? 1 : alpha; g.drawImage(sprite(col), x - sz, y - sz, sz * 2, sz * 2);
        if (vis && n.recent) { g.globalAlpha = 0.5; g.strokeStyle = col; g.lineWidth = 1; g.beginPath(); g.arc(x, y, 5 * zs, 0, TAU); g.stroke(); }
        g.globalAlpha = 1;
      }
      if (selected) {
        const n = lay.nodes.find((x) => x.m.id === selected);
        if (n) {
          const [x, y] = P(n.ang, n.rf);
          g.save(); g.translate(x, y); g.rotate(t / 600); g.strokeStyle = "#fff"; g.lineWidth = 1.5; g.shadowColor = "#fff"; g.shadowBlur = 8;
          for (let i = 0; i < 4; i++) { g.beginPath(); g.arc(0, 0, 10, (i * TAU) / 4 + 0.2, (i * TAU) / 4 + 1.2); g.stroke(); }
          g.restore();
        }
      }

      // hub
      const hp = 1 + Math.sin(t / 420) * 0.05;
      g.fillStyle = hexA(C.accent, 0.07); g.strokeStyle = C.accent; g.lineWidth = 1.3; g.shadowColor = C.accent; g.shadowBlur = 12;
      g.beginPath(); g.arc(CX, CY, R * 0.035 * hp + 10, 0, TAU); g.fill(); g.stroke(); g.shadowBlur = 0;
      g.textAlign = "center"; g.textBaseline = "middle";
      g.fillStyle = C.accent; g.font = "600 10px 'IBM Plex Mono', monospace"; g.fillText("HIFZ", CX, CY - 5);
      g.fillStyle = C.text2; g.font = "9px 'IBM Plex Mono', monospace"; g.fillText(String(lay.nodes.length), CX, CY + 7);

      // agent blips
      for (const b of blips) {
        const ls = liveState(b.l), busy = ls === "working", stuck = stuckPids.has(b.l.pid) || ls === "stuck";
        const hue = agentHue(b.agent.id), ring = stuck ? C.danger : hue;
        const [x, y] = P(b.ang, b.rf);
        const per = stuck ? 600 : busy ? 900 : 2400, ph = (t % per) / per;
        g.strokeStyle = hexA(ring, (1 - ph) * (busy || stuck ? 0.9 : 0.35)); g.lineWidth = 1.5;
        g.beginPath(); g.arc(x, y, 5 + ph * (busy || stuck ? 18 : 10), 0, TAU); g.stroke();
        const hov = hover?.type === "blip" && hover.b === b;
        g.save(); g.translate(x, y); g.rotate(Math.PI / 4); g.fillStyle = busy || hov || stuck ? hue : hexA(hue, 0.55);
        g.shadowColor = hue; g.shadowBlur = busy || hov ? 14 : 5;
        const s = hov ? 6.5 : 5; g.fillRect(-s, -s, s * 2, s * 2);
        if (stuck) { g.strokeStyle = C.danger; g.lineWidth = 1.5; g.strokeRect(-s - 2, -s - 2, s * 2 + 4, s * 2 + 4); }
        g.restore(); g.shadowBlur = 0;
        g.font = "9px 'IBM Plex Mono', monospace"; g.fillStyle = hexA(hue, busy || hov ? 1 : 0.75);
        const out = b.rf > 0.5 ? 1 : -1, ld = 13 + (b.n % 2) * 11;
        const lx = x + Math.cos(b.ang) * ld * out, ly = y + Math.sin(b.ang) * ld * out;
        g.textAlign = Math.abs(Math.cos(b.ang)) < 0.3 ? "center" : Math.cos(b.ang) * out > 0 ? "left" : "right";
        g.textBaseline = Math.abs(Math.sin(b.ang)) < 0.3 ? "middle" : Math.sin(b.ang) * out > 0 ? "top" : "bottom";
        g.fillText(b.agent.id, lx, ly);
      }
    };
    raf = requestAnimationFrame(frame);
    const vis = () => { cancelAnimationFrame(raf); if (!document.hidden) { last = performance.now(); raf = requestAnimationFrame(frame); } };
    document.addEventListener("visibilitychange", vis);
    return () => { cancelAnimationFrame(raf); document.removeEventListener("visibilitychange", vis); };
  }, []);

  // ---------- interaction ----------
  const local = (e: { clientX: number; clientY: number }) => {
    const r = cv.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };
  const pick = (x: number, y: number): Hover => {
    const { lay, blips, view: v } = st.current;
    let best: Hover = null, bd = 12;
    for (const b of blips) { const [bx, by] = toScreen(b.ang, b.rf); const d = Math.hypot(bx - x, by - y); if (d < bd) { bd = d; best = { type: "blip", b }; } }
    if (best) return best;
    bd = 9;
    for (const n of lay.nodes) {
      if (v.kind && ringOf(v.kind) !== ringOf(n.m.kind)) continue;
      const [nx, ny] = toScreen(n.ang, n.rf); const d = Math.hypot(nx - x, ny - y);
      if (d < bd) { bd = d; best = { type: "node", n }; }
    }
    if (best) return best;
    const { CX, CY, R } = geom();
    const dx = x - CX - v.panX, dy = y - CY - v.panY, dist = Math.hypot(dx, dy) / (R * v.zoom);
    if (dist > HUB_RF && dist < 1.08) {
      const a = Math.atan2(dy, dx);
      const i = lay.sectors.findIndex((s) => ((((a - s.a0) % TAU) + TAU) % TAU) < s.a1 - s.a0);
      if (i >= 0) return { type: "sector", i };
    }
    return null;
  };
  const same = (a: Hover, b: Hover) => a?.type === b?.type && (a?.type === "node" ? a.n === (b as any).n : a?.type === "blip" ? a.b === (b as any).b : a?.type === "sector" ? a.i === (b as any).i : true);
  const pointer = useRef({ x: 0, y: 0 });
  const placeTip = (x: number, y: number) => {
    pointer.current = { x, y };
    const el = tip.current;
    if (!el) return;
    const { w, h } = size.current;
    el.style.left = Math.max(4, Math.min(w - el.offsetWidth - 6, x + 14)) + "px";
    el.style.top = Math.max(4, Math.min(h - el.offsetHeight - 6, y + 14)) + "px";
  };

  useLayoutEffect(() => { if (hover) placeTip(pointer.current.x, pointer.current.y); }, [hover]);

  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const [sx, sy] = local(e);
      const { CX, CY } = geom();
      setView((v) => {
        const z = Math.min(8, Math.max(0.6, v.zoom * Math.exp(-e.deltaY * 0.0015)));
        const k = z / v.zoom;
        return { ...v, zoom: z, panX: sx - CX - k * (sx - CX - v.panX), panY: sy - CY - k * (sy - CY - v.panY) };
      });
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, [setView]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, moved: false, px: view.panX, py: view.panY };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    const [x, y] = local(e);
    if (d) {
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) >= 4) { d.moved = true; setDragging(true); setHover(null); cv.current?.setPointerCapture(e.pointerId); }
      if (d.moved) { setView((v) => ({ ...v, panX: d.px + dx, panY: d.py + dy })); return; }
    }
    const p = pick(x, y);
    if (!same(p, hover)) setHover(p);
    placeTip(x, y);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setDragging(false);
    if (d?.moved) return;
    const [x, y] = local(e);
    const p = pick(x, y);
    if (p?.type === "node") props.onSelect(p.n.m.id);
    else if (p?.type === "blip") props.onAgent(p.b.agent, p.b.l);
    else if (p?.type === "sector") setView((v) => ({ ...v, focus: v.focus === p.i ? null : p.i }));
    else setView((v) => (v.focus === null ? v : { ...v, focus: null }));
  };

  const z = view.zoom;
  const kindCounts = RINGS.map((r) => memories.filter((m) => r.kinds.includes(m.kind)).length);
  const sel = lay.nodes.find((n) => n.m.id === selected);

  return (
    <section className="panel radar" style={{ flex: big ? "1 1 100%" : "1 1 380px" }} aria-label="Radar">
      <div className="panel-head">
        <span>RADAR</span>
        <span className="sub">{memories.length} memories · {blips.length} agents{view.kind ? ` · ${view.kind}` : ""}{view.focus !== null && lay.sectors[view.focus] ? ` · ${lay.sectors[view.focus].name}` : ""}{view.paused ? " · paused" : ""}</span>
        <span className="grow" />
        {(z !== 1 || view.panX || view.panY || view.rot) ? <button className="btn" onClick={() => setView((v) => ({ ...v, zoom: 1, panX: 0, panY: 0, rot: 0 }))}>reset <span className="muted">0</span></button> : null}
        <button className="btn" onClick={() => setView((v) => ({ ...v, paused: !v.paused }))} title="Pause sweep (Space)">{view.paused ? "▶" : "❚❚"}</button>
        <button className="btn big solid" aria-pressed={big} onClick={props.onToggleBig}>{big ? "⤡ Collapse" : "⤢ Enlarge"} <span className="muted">R</span></button>
      </div>
      <div className="radar-body">
        <div ref={wrap} className={`radar-canvas${dragging ? " dragging" : ""}${hover ? " pointing" : ""}`} style={{ height: big ? "max(480px, calc(100vh - 360px))" : 400 }}>
          <canvas ref={cv} role="img" aria-label={`Radar of ${memories.length} memories and ${blips.length} live agents`}
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerLeave={() => setHover(null)}
            onDoubleClick={(e) => { const [x, y] = local(e); const p = pick(x, y); if (p?.type === "node") props.onOpen(p.n.m.id); }} />
          {hover && !dragging && <div ref={tip} className="rtip" style={{ "--c": tipColor(hover) } as React.CSSProperties}><TipBody h={hover} sectors={lay.sectors} nodes={lay.nodes} blips={blips} alerts={props.alerts} /></div>}
        </div>

        {big && (
          <div className="legend">
            <div>
              <div className="muted" style={{ marginBottom: 8 }}>KINDS · F</div>
              <div className="col" style={{ gap: 6 }}>
                {RINGS.map((r, i) => (
                  <div key={r.label} className={`k${view.kind && ringOf(view.kind) !== r ? " off" : ""}`} onClick={() => setView((v) => ({ ...v, kind: v.kind && ringOf(v.kind) === r ? null : r.kinds[0] }))}>
                    <span className="sw" style={{ background: r.color, boxShadow: `0 0 6px ${r.color}` }} /><span className="grow">{r.label}</span><span className="muted">{kindCounts[i]}</span>
                  </div>
                ))}
              </div>
            </div>
            <div>
              <div className="muted" style={{ marginBottom: 8 }}>FOCUS SECTOR · ⌥1–{Math.min(lay.sectors.length, 9)} · click a sector</div>
              <div className="row wrap" style={{ gap: 6 }}>
                {lay.sectors.map((s, i) => (
                  <button key={s.name} className="chip" aria-pressed={view.focus === i} style={{ borderColor: view.focus === i ? s.color : undefined, color: view.focus === i ? s.color : undefined }}
                    onClick={() => setView((v) => ({ ...v, focus: v.focus === i ? null : i }))}><span className="sw" style={{ background: s.color, marginRight: 6 }} />{s.name} {s.n}</button>
                ))}
              </div>
            </div>
            {blips.length > 0 && (
              <div>
                <div className="muted" style={{ marginBottom: 8 }}>AGENTS · click a ◆ to watch</div>
                <div className="col" style={{ gap: 4 }}>
                  {blips.map((b) => { const ls = liveState(b.l); return (
                    <div key={`${b.agent.id}:${b.l.pid}`} className="k" onClick={() => props.onAgent(b.agent, b.l)}>
                      <span className="sw" style={{ background: agentHue(b.agent.id), borderRadius: 1, transform: "rotate(45deg)" }} />
                      <span className="grow clip">{b.agent.id} · {liveWhere(b.l)}</span><span style={{ color: STATE_META[ls].color }}>{STATE_META[ls].label}</span>
                    </div>
                  ); })}
                </div>
              </div>
            )}
            {props.detail ? <MemoryCard m={props.detail} /> : <div className="memcard muted">no memory selected · J/K to step · hover a dot</div>}
            <div className="muted">hover inspect · click select · dbl-click open · scroll zoom · drag pan · Esc collapse</div>
          </div>
        )}
      </div>
      {!big && sel && (
        <div className="mono" style={{ padding: "0 12px 10px", fontSize: 11, color: C.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", cursor: "pointer" }} onClick={() => props.onOpen(sel.m.id)}>
          <span style={{ color: kindColor(sel.m.kind) }}>{sel.m.id}</span> · {sel.m.kind} · {sel.m.project === "*" ? "global" : sel.m.project} — <span style={{ color: C.text2 }}>{sel.m.body}</span>
        </div>
      )}
    </section>
  );
}

const tipColor = (h: Hover) => (h?.type === "node" ? kindColor(h.n.m.kind) : h?.type === "blip" ? agentHue(h.b.agent.id) : h?.type === "sector" ? C.accent : C.accent);

function TipBody({ h, sectors, nodes, blips, alerts }: { h: Hover; sectors: Sector[]; nodes: Node[]; blips: Blip[]; alerts: Alert[] }) {
  if (h?.type === "node") {
    const m = h.n.m;
    return <>
      <div className="t1">{m.id} · {m.kind}{m.key ? `:${m.key}` : ""}</div>
      <div className="t2">{m.project === "*" ? "global" : m.project}{m.area ? `/${m.area}` : ""} · {ago(m.updated)} ago{m.source.agent ? ` · via ${m.source.agent}` : ""}{m.supersedes ? ` · supersedes ${m.supersedes}` : ""}</div>
      <div className="tb">{clip(m.body, 320)}</div>
      {m.tags.length > 0 && <div className="t2">#{m.tags.join(" #")}</div>}
    </>;
  }
  if (h?.type === "blip") {
    const { l, agent } = h.b;
    const ls = liveState(l), meta = STATE_META[ls];
    const mine = alerts.filter((a) => a.pid === l.pid);
    return <>
      <div className="t1">{agent.id} · pid {l.pid} · <span style={{ color: meta.color }}>{meta.label}</span></div>
      <div className="t2">{liveWhere(l)}{l.model ? ` · ${l.model}` : ""} · up {l.startedAgo}</div>
      <div className="tb" style={{ color: C.text }}>{liveName(l)}</div>
      {l.lastTool && <div className="tb mono">▸ {clip(l.lastTool, 140)}</div>}
      {l.lastPrompt && l.lastPrompt !== l.title && <div className="tb">❯ {clip(l.lastPrompt, 160)}</div>}
      {mine.map((a) => <div key={a.id} className="tb" style={{ color: a.severity === "warn" ? C.danger : C.amber }}>⚠ {a.summary}</div>)}
      <div className="t2">click to watch the session</div>
    </>;
  }
  if (h?.type === "sector") {
    const s = sectors[h.i];
    const ns = nodes.filter((n) => n.sector === h.i);
    const live = blips.filter((b) => b.sector === h.i).length;
    return <>
      <div className="t1" style={{ color: s.color }}>{s.name}</div>
      <div className="t2">{s.n} memories · {s.areas.length} area{s.areas.length === 1 ? "" : "s"}{live ? ` · ${live} live agent${live > 1 ? "s" : ""}` : ""}</div>
      <div className="tkinds">{RINGS.map((r) => { const n = ns.filter((x) => r.kinds.includes(x.m.kind)).length; return n ? <span key={r.label}><i style={{ background: r.color }} />{r.label} {n}</span> : null; })}</div>
      <div className="t2">click to focus</div>
    </>;
  }
  return null;
}

/** Memories in J/K order for the current view: focused sector + kind filter, newest first. */
export function stepOrder(memories: Memory[], view: RadarView): Memory[] {
  const { sectors } = layout(memories, view.rot);
  const focus = view.focus !== null ? sectors[view.focus] : null;
  return memories
    .filter((m) => (!focus || focus.members.has(m.project)) && (!view.kind || ringOf(view.kind) === ringOf(m.kind)))
    .sort((a, b) => b.updated.localeCompare(a.updated));
}
