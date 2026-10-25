// Embedding bake-off: recall@5 and MRR of each embedder at finding a memory from a short derived query.
import type { Embedder, Memory } from "@hifz/core";

const STOP = new Set(("the a an and or but if then else of to in on at by for with from as is are was were be been being it its this that these those " +
  "not no yes do does did done has have had will would can could should may might must use used uses using via per into over under than so " +
  "all any each more most some such only also just very when where what which who why how now new old one two via etc user users out own too yet get got set see let lets via now also off ok").split(" "));

export const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w));

// Query = key words + the 3 rarest salient body words (never the full body).
export function deriveQueries(memories: Memory[]): { q: string; id: string }[] {
  const df = new Map<string, number>();
  for (const m of memories) for (const w of new Set(words(m.body))) df.set(w, (df.get(w) ?? 0) + 1);
  return memories.map((m) => {
    const keyWords = m.key.split(/[^a-z0-9]+/i).filter((w) => w.length > 1 && w.toLowerCase() !== "status");
    const kw = new Set(keyWords.map((w) => w.toLowerCase()));
    const body = [...new Set(words(m.body))].filter((w) => !kw.has(w));
    const salient = body.map((w, i) => ({ w, i, df: df.get(w) ?? 1 })).sort((a, b) => a.df - b.df || a.i - b.i).slice(0, keyWords.length ? 3 : 4).sort((a, b) => a.i - b.i).map((x) => x.w);
    return { q: [...keyWords, ...salient].join(" "), id: m.id };
  });
}

export const docText = (m: Memory) => (m.key ? `${m.key}: ${m.body}` : m.body);

function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}
const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

export async function runBakeoff(input: { memories: Memory[]; embedders: Embedder[]; queries?: { q: string; id: string }[] }):
  Promise<{ embedder: string; recallAt5: number; mrr: number; msPerDoc: number }[]> {
  const docs = input.memories;
  const queries = (input.queries ?? deriveQueries(docs)).filter((q) => q.q.trim() && docs.some((d) => d.id === q.id));
  const results = [];
  for (const e of input.embedders) {
    const t0 = performance.now();
    const dv = (await e.embed(docs.map(docText), "document")).map(normalize);
    const msPerDoc = docs.length ? (performance.now() - t0) / docs.length : 0;
    const qv = (await e.embed(queries.map((q) => q.q), "query")).map(normalize);
    let hit5 = 0, rr = 0;
    queries.forEach((q, i) => {
      const target = docs.findIndex((d) => d.id === q.id);
      const s = dot(qv[i], dv[target]);
      let rank = 1;
      for (let j = 0; j < dv.length; j++) if (j !== target && dot(qv[i], dv[j]) > s) rank++;
      if (rank <= 5) hit5++;
      rr += 1 / rank;
    });
    const n = queries.length || 1;
    results.push({ embedder: e.id, recallAt5: hit5 / n, mrr: rr / n, msPerDoc });
  }
  return results;
}
