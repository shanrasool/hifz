import { useEffect, useMemo, useState } from "react";
import type { GraphEdge, GraphNode } from "../types";
import { useStore } from "../store";
import { C, clip, hash01, kindColor } from "../ui";

/** Minimal graph view: projects on a circle, their nodes clustered around them, edges as lines. */
export function Graph({ project, onOpenMemory }: { project: string; onOpenMemory: (id: string) => void }) {
  const { api, fail } = useStore();
  const [g, setG] = useState<{ nodes: GraphNode[]; edges: GraphEdge[] } | null>(null);
  useEffect(() => { api.graph(project || undefined).then(setG).catch(fail); }, [api, project, fail]);

  const pos = useMemo(() => {
    const out = new Map<string, [number, number]>();
    if (!g) return out;
    const projects = [...new Set(g.nodes.map((n) => n.project))];
    projects.forEach((p, i) => {
      const a = (i / projects.length) * 2 * Math.PI - Math.PI / 2;
      const [cx, cy] = projects.length === 1 ? [450, 310] : [450 + Math.cos(a) * 250, 310 + Math.sin(a) * 170];
      for (const n of g.nodes.filter((x) => x.project === p)) {
        const r = 14 + hash01(n.id, 3) * 90, t = hash01(n.id, 4) * 2 * Math.PI;
        out.set(n.id, [cx + Math.cos(t) * r, cy + Math.sin(t) * r * 0.8]);
      }
    });
    return out;
  }, [g]);

  return (
    <div className="page">
      <div className="row mono" style={{ font: "600 12px var(--mono)" }}><span>GRAPH</span><span className="muted" style={{ fontWeight: 400 }}>{g ? `${g.nodes.length} nodes · ${g.edges.length} edges` : "loading…"} · {project || "all projects"}</span></div>
      <div className="panel" style={{ display: "flex" }}>
        {g && (
          <svg viewBox="0 0 900 620" style={{ width: "100%", height: "calc(100vh - 120px)", minHeight: 400 }} role="img" aria-label="Memory graph">
            <g stroke={C.line} strokeWidth={1}>
              {g.edges.map((e, i) => { const a = pos.get(e.from), b = pos.get(e.to); return a && b ? <line key={i} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke={e.type === "supersedes" ? C.accentLine : C.line} strokeDasharray={e.type === "same-key" ? "3 3" : undefined} /> : null; })}
            </g>
            {g.nodes.map((n) => { const p = pos.get(n.id); if (!p) return null; return (
              <circle key={n.id} cx={p[0]} cy={p[1]} r={n.type === "memory" ? 4 : 3} fill={n.kind ? kindColor(n.kind) : C.dim} style={{ cursor: n.type === "memory" ? "pointer" : undefined }} onClick={() => n.type === "memory" && onOpenMemory(n.id)}>
                <title>{`${n.id} · ${n.project}\n${clip(n.label, 120)}`}</title>
              </circle>
            ); })}
          </svg>
        )}
      </div>
    </div>
  );
}
