// Terse text renderings (one line per hit) shared by the MCP tools and the CLI. Ported from legacy mem.ts.
import type { AgentInfo, ChunkView, Memory, MemoryRef, Run, SearchHit, WriteResult } from "@hifz/core";

export const clip = (s: string, n: number) => { s = s.replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const where = (project: string, area: string) => project + (area ? "/" + area : "");

export function hitLine(h: SearchHit): string {
  if (h.type === "memory")
    return `${h.id} ${where(h.project, h.area)} ${h.kind}${h.key ? ":" + h.key : ""} (${h.updated.slice(0, 10)}) ${clip(h.body, 220)}`;
  return `${h.id} ${h.path}:${h.line}${h.heading ? " § " + clip(h.heading, 60) : ""} — ${clip(h.snip, 200)}`;
}
export const hitsText = (hits: SearchHit[]) => hits.map(hitLine).join("\n") || "no hits";

export function memoryLine(m: Memory, n = 140): string {
  return `${m.id} ${where(m.project, m.area)} ${m.kind}${m.key ? ":" + m.key : ""} ${clip(m.body, n)}`;
}

export function memoryText(m: Memory & { chain?: MemoryRef[] }): string {
  const src = [m.source?.agent, m.source?.via].filter(Boolean).join("/");
  return `${m.id} [${m.status}] ${where(m.project, m.area)} ${m.kind}${m.key ? ":" + m.key : ""} tags=${m.tags.join(",")} updated=${m.updated} src=${src}\n${m.body}` +
    (m.links.length ? "\nlinks: " + m.links.join(" ") : "") +
    (m.chain?.length ? "\nchain: " + m.chain.map((c) => `${c.id}[${c.status}]`).join(" ") : "");
}

export function chunkText(c: ChunkView, around = 0): string {
  const self = parseInt(c.id.replace(/^c/, ""));
  return `${c.path}:${c.line}\n` + c.rows.map((x) => (x.id === self || !around ? "" : `--- c${x.id}\n`) + x.body).join("\n");
}

export const writeText = (r: WriteResult) => `${r.id} saved${r.superseded ? ` (superseded ${r.superseded})` : ""}`;
export const closeText = (m: Memory) => `${m.id} -> ${m.status}`;

export function runLine(r: Run): string {
  return `${r.id} ${r.req.agent} ${r.status} mode=${r.req.mode} ${r.req.headless ? "headless" : "terminal"} depth=${r.depth}` +
    (r.exitCode != null ? ` exit=${r.exitCode}` : "") + ` by=${r.req.requestedBy} — ${clip(r.req.prompt, 80)}`;
}

export function agentLines(list: AgentInfo[]): string {
  const yn = (b: boolean | null) => (b === null ? "-" : b ? "y" : "n");
  return list.map((a) => {
    const head = `${a.id} ${a.installed ? "installed" : "missing"}${a.version ? " " + a.version : ""} mcp=${yn(a.wiring.mcp)} rules=${yn(a.wiring.rules)} hooks=${yn(a.wiring.hooks)} live=${a.live.length}`;
    const live = a.live.map((l) => `  pid ${l.pid} ${l.scope.project ? where(l.scope.project, l.scope.area) : l.cwd || "?"}` +
      (l.model ? ` ${l.model}` : "") + (l.runId ? ` run=${l.runId}` : "") + (l.lastPrompt ? ` — ${clip(l.lastPrompt, 80)}` : ""));
    return [head, ...live].join("\n");
  }).join("\n") || "no agents";
}
