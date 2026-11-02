import type { AskContext, AskEvent, Memory, SearchHit } from "@hifz/core";

export function mem(id: string, body: string, extra: Partial<Memory> = {}): Memory {
  return { id, project: "acme-app", area: "", kind: "decision", key: "", status: "active", tags: [], supersedes: null, links: [], source: {},
    created: "2026-10-01T00:00:00Z", updated: "2026-10-01T00:00:00Z", body, ...extra };
}

export function fakeCore(memories: Memory[]): AskContext["core"] & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async search(q) {
      calls.push(`search:${q}`);
      const ws = q.toLowerCase().split(/\W+/).filter(Boolean);
      return memories.filter((m) => ws.some((w) => m.body.toLowerCase().includes(w))).map<SearchHit>((m, i) => ({ type: "memory", id: m.id, score: 1 / (i + 1),
        project: m.project, area: m.area, kind: m.kind, key: m.key, body: m.body, updated: m.updated }));
    },
    getMemory(id) { calls.push(`get:${id}`); const m = memories.find((x) => x.id === id); return m ? { ...m, chain: [] } : null; },
    getChunk(id) { calls.push(`chunk:${id}`); return id === "c7" ? { id: "c7", project: "acme-app", area: "", path: "docs/x.md", abs: "/x/docs/x.md", heading: "Deploy", line: 3, rows: [{ id: 7, heading: "Deploy", line: 3, body: "run deploy.sh" }], fileChunks: 1 } : null; },
    listMemories(f) { calls.push(`list:${f?.kind ?? ""}`); return memories.filter((m) => !f?.kind || m.kind === f.kind); },
    brief(s) { calls.push(`brief:${s.project}`); return `brief for ${s.project}`; },
    projects() { return []; },
  };
}

export async function collect(it: AsyncIterable<AskEvent>): Promise<AskEvent[]> {
  const out: AskEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

export function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
