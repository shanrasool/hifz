import { expect, test } from "bun:test";
import type { Embedder } from "@hifz/core";
import { QWEN3_QUERY, createEmbedder, embedPrefix } from "../src/embed.ts";
import { deriveQueries, runBakeoff, words } from "../src/bakeoff.ts";
import { mem } from "./fakes.ts";

function fakeFetch(dim = 3) {
  const reqs: { url: string; body: any }[] = [];
  const fn = (async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    reqs.push({ url: String(url), body });
    const vecs = body.input.map((t: string, i: number) => Array.from({ length: dim }, (_, k) => t.length + i + k));
    if (String(url).endsWith("/api/embed")) return Response.json({ model: body.model, embeddings: vecs });
    return Response.json({ data: vecs.map((embedding: number[], index: number) => ({ index, embedding })).reverse() });
  }) as unknown as typeof fetch;
  return { fn, reqs };
}

test("prefixes: qwen3 query instruction, embeddinggemma and nomic task prompts", () => {
  expect(embedPrefix("qwen3-embedding:0.6b", "query")).toBe("Instruct: Given a search query, retrieve relevant memories and docs\nQuery: ");
  expect(embedPrefix("qwen3-embedding:0.6b", "document")).toBe("");
  expect(embedPrefix("embeddinggemma", "query")).toBe("task: search result | query: ");
  expect(embedPrefix("nomic-embed-text", "document")).toBe("search_document: ");
  expect(embedPrefix("bge-m3", "query")).toBe("");
});

test("Ollama provider uses native /api/embed with batching; dims discovered", async () => {
  const f = fakeFetch(4);
  const e = createEmbedder({ provider: "ollama", model: "qwen3-embedding:0.6b" }, [{ id: "ollama", kind: "openai-compatible", baseURL: "http://127.0.0.1:11434/v1" }], f.fn);
  expect(e.id).toBe("ollama:qwen3-embedding:0.6b");
  expect(e.dims).toBeNull();
  const v = await e.embed(Array.from({ length: 70 }, (_, i) => `doc ${i}`), "document");
  expect(v.length).toBe(70);
  expect(v[0]).toBeInstanceOf(Float32Array);
  expect(e.dims).toBe(4);
  expect(f.reqs.map((r) => r.body.input.length)).toEqual([32, 32, 6]);
  expect(f.reqs[0].url).toBe("http://127.0.0.1:11434/api/embed");
  await e.embed(["perps"], "query");
  expect(f.reqs.at(-1)!.body.input).toEqual([QWEN3_QUERY + "perps"]);
});

test("openai-compatible /v1/embeddings, re-sorted by index", async () => {
  const f = fakeFetch(2);
  const e = createEmbedder({ provider: "lms", model: "nomic-embed-text" }, [{ id: "lms", kind: "openai-compatible", baseURL: "http://127.0.0.1:1234" }], f.fn);
  const v = await e.embed(["a", "bbb"], "document");
  expect(f.reqs[0].url).toBe("http://127.0.0.1:1234/v1/embeddings");
  expect(Array.from(v[0])).toEqual([18, 19]); // "search_document: a".length + index 0
  expect(Array.from(v[1])).toEqual([21, 22]);
  expect(() => createEmbedder({ provider: "nope", model: "x" }, [], f.fn)).toThrow();
  expect(() => createEmbedder({ provider: "claude", model: "x" }, [{ id: "claude", kind: "claude" }], f.fn)).toThrow();
});

const MEMS = [
  mem("m1", "Perps route through Phoenix because its order books are deepest on Solana.", { key: "perps-venue" }),
  mem("m2", "Wallet onboarding uses passkeys; seed phrases rejected for retention reasons.", { key: "wallet-onboarding" }),
  mem("m3", "Buildings art direction: isometric low-poly, warm palette, no outlines.", { key: "art-direction" }),
  mem("m4", "Daemon binds 127.0.0.1 only and needs the token header on every request.", { key: "" }),
];

test("deriveQueries uses key words + a few rare body words, never the full body", () => {
  const qs = deriveQueries(MEMS);
  expect(qs.map((q) => q.id)).toEqual(["m1", "m2", "m3", "m4"]);
  expect(qs[0].q.startsWith("perps venue ")).toBe(true);
  for (const [i, q] of qs.entries()) {
    const n = q.q.split(" ").length;
    expect(n).toBeLessThanOrEqual(MEMS[i].key.split("-").filter(Boolean).length + 4);
    expect(q.q.length).toBeLessThan(MEMS[i].body.length);
  }
  expect(words("The API is on 127 and uses Bun")).toEqual(["api", "bun"]);
});

// Bag-of-words embedder: perfect recall on derived queries, a constant one: chance level.
function bow(id: string): Embedder {
  const vocab = new Map<string, number>();
  return { id, dims: 256, async embed(texts) {
    return texts.map((t) => { const v = new Float32Array(256); for (const w of words(t)) { if (!vocab.has(w)) vocab.set(w, vocab.size % 256); v[vocab.get(w)!] += 1; } return v; });
  } };
}
const constant: Embedder = { id: "constant", dims: 2, async embed(texts) { return texts.map(() => Float32Array.from([1, 1])); } };

test("runBakeoff scores recall@5 / MRR with brute-force cosine", async () => {
  const res = await runBakeoff({ memories: MEMS, embedders: [bow("bow"), constant] });
  expect(res[0]).toMatchObject({ embedder: "bow", recallAt5: 1, mrr: 1 });
  expect(res[0].msPerDoc).toBeGreaterThanOrEqual(0);
  expect(res[1]).toMatchObject({ embedder: "constant", recallAt5: 1, mrr: 1 }); // ties rank first; only 4 docs
  const custom = await runBakeoff({ memories: MEMS, embedders: [bow("bow")], queries: [{ q: "isometric palette", id: "m3" }, { q: "x", id: "missing" }] });
  expect(custom[0]).toMatchObject({ recallAt5: 1, mrr: 1 });
});
