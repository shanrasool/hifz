// Loads legacy mem rows (tasks/legacy/memories.jsonl) as hifz Memory objects, for bake-offs and dry runs.
import type { Kind, Memory } from "@hifz/core";

export async function loadLegacyMemories(path: string, opts: { status?: string; limit?: number } = {}): Promise<Memory[]> {
  const rows = (await Bun.file(path).text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return rows
    .filter((r) => !opts.status || r.status === opts.status)
    .slice(0, opts.limit ?? Infinity)
    .map((r) => ({
      id: `m${r.id}`, project: r.project, area: r.area ?? "", kind: r.kind as Kind, key: r.key ?? "", status: r.status,
      tags: r.tags ? String(r.tags).split(",").map((t: string) => t.trim()).filter(Boolean) : [], supersedes: r.supersedes ? `m${r.supersedes}` : null,
      links: [], source: { agent: "import" }, created: r.created, updated: r.updated, body: r.body,
    }));
}
