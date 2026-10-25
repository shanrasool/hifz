// The four memory tools our own agent loop (openai-compatible brain) exposes, bound to ctx.core.
import type { AskContext, Kind, SearchHit, Status } from "@hifz/core";
import { KINDS, STATUSES } from "@hifz/core";
import { clip, oneLine } from "./prompt.ts";

export const TOOL_DEFS = [
  { type: "function", function: { name: "search", description: "Search memories (m ids) and indexed md doc chunks (c ids). Terse keyword query.",
    parameters: { type: "object", properties: { q: { type: "string" }, project: { type: "string", description: "project name; omit = current first, then all" },
      kind: { type: "string", enum: [...KINDS] }, limit: { type: "number" } }, required: ["q"] } } },
  { type: "function", function: { name: "get", description: "Full text of an id (m12 / c345). around=N adds neighbouring doc chunks.",
    parameters: { type: "object", properties: { id: { type: "string" }, around: { type: "number" } }, required: ["id"] } } },
  { type: "function", function: { name: "list", description: "List memories, newest first, filtered by project / kind / status.",
    parameters: { type: "object", properties: { project: { type: "string" }, kind: { type: "string", enum: [...KINDS] },
      status: { type: "string", enum: [...STATUSES] }, limit: { type: "number" } } } } },
  { type: "function", function: { name: "brief", description: "Status / decisions / todos / preferences brief for a project.",
    parameters: { type: "object", properties: { project: { type: "string" }, area: { type: "string" } } } } },
] as const;

type Core = AskContext["core"];

export function hitLine(h: SearchHit): string {
  if (h.type === "memory") return `[${h.id}] ${h.kind}${h.key ? " " + h.key : ""} (${h.project}${h.area ? "/" + h.area : ""}, ${h.updated.slice(0, 10)}): ${clip(oneLine(h.body), 300)}`;
  return `[${h.id}] ${h.project}:${h.path}:${h.line}${h.heading ? " #" + h.heading : ""}: ${clip(oneLine(h.snip), 300)}`;
}

const asKind = (k: unknown) => (KINDS as readonly string[]).includes(String(k)) ? (k as Kind) : undefined;
const asStatus = (s: unknown) => (STATUSES as readonly string[]).includes(String(s)) ? (s as Status) : undefined;
const num = (n: unknown, d: number, max: number) => Math.max(1, Math.min(max, Number.isFinite(Number(n)) && n !== null && n !== "" ? Number(n) : d));

export async function runTool(name: string, a: Record<string, unknown>, core: Core, defaultProject?: string, here?: AskContext["here"]): Promise<string> {
  const project = typeof a.project === "string" && a.project ? a.project : undefined;
  switch (name) {
    case "search": {
      const hits = await core.search(String(a.q ?? ""), { project, kind: asKind(a.kind), limit: num(a.limit, 8, 20), here: here ?? (defaultProject ? { project: defaultProject, area: "" } : undefined) });
      return hits.length ? hits.map(hitLine).join("\n") : "no hits";
    }
    case "get": {
      const id = String(a.id ?? "").trim().replace(/^\[|\]$/g, "");
      if (id.startsWith("m")) {
        const m = core.getMemory(id);
        if (!m) return `${id}: not found`;
        const chain = m.chain.length ? "\nhistory:\n" + m.chain.map((r) => `- ${r.id} (${r.status}, ${r.updated.slice(0, 10)}): ${clip(oneLine(r.body), 200)}`).join("\n") : "";
        return `[${m.id}] ${m.kind}${m.key ? " " + m.key : ""} ${m.status} (${m.project}${m.area ? "/" + m.area : ""}, updated ${m.updated})\n${m.body}${chain}`;
      }
      if (id.startsWith("c")) {
        const c = core.getChunk(id, num(a.around, 0, 3));
        if (!c) return `${id}: not found`;
        return `[${c.id}] ${c.project}:${c.path} (${c.fileChunks} chunks in file)\n` + c.rows.map((r) => `--- c${r.id} line ${r.line}${r.heading ? " #" + r.heading : ""}\n${r.body}`).join("\n");
      }
      return `${id}: ids look like m12 or c345`;
    }
    case "list": {
      const ms = core.listMemories({ project: project ?? defaultProject, kind: asKind(a.kind), status: asStatus(a.status) ?? "active", limit: num(a.limit, 20, 50) });
      return ms.length ? ms.map((m) => `[${m.id}] ${m.kind}${m.key ? " " + m.key : ""} (${m.project}, ${m.updated.slice(0, 10)}): ${clip(oneLine(m.body), 200)}`).join("\n") : "no memories";
    }
    case "brief": {
      const p = project ?? defaultProject ?? here?.project ?? "";
      return core.brief({ project: p, area: typeof a.area === "string" ? a.area : p === here?.project ? here.area : "" }) || "empty brief";
    }
    default:
      return `unknown tool ${name}; use search, get, list or brief`;
  }
}

// Retrieve-then-answer context for models that cannot call tools.
export async function retrieveContext(q: string, core: Core, project?: string, here?: AskContext["here"]): Promise<{ text: string; ids: string[] }> {
  const hits = await core.search(q, { project, limit: 10, here });
  const lines: string[] = [];
  for (const h of hits) {
    if (h.type === "memory") {
      const m = core.getMemory(h.id);
      lines.push(`[${h.id}] ${h.kind}${h.key ? " " + h.key : ""} (${h.project}, ${h.updated.slice(0, 10)}): ${clip(oneLine(m?.body ?? h.body), 600)}`);
    } else lines.push(hitLine(h));
  }
  return { text: lines.join("\n"), ids: hits.map((h) => h.id) };
}
