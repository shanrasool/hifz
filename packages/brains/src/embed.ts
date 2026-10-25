// Embedders: Ollama native /api/embed, or any openai-compatible /v1/embeddings.
import type { Embedder, ModelChoice, ProviderConfig } from "@hifz/core";
import { authHeaders, defaultBaseURL, isOllama, v1Base } from "./openai.ts";
import { clip } from "./prompt.ts";

export const QWEN3_QUERY = "Instruct: Given a search query, retrieve relevant memories and docs\nQuery: ";

// Per-family instruction prefixes (each model's documented retrieval prompts).
export function embedPrefix(model: string, kind: "query" | "document"): string {
  const m = model.toLowerCase();
  if (m.includes("qwen3-embedding")) return kind === "query" ? QWEN3_QUERY : "";
  if (m.includes("embeddinggemma")) return kind === "query" ? "task: search result | query: " : "title: none | text: ";
  if (m.includes("nomic-embed")) return kind === "query" ? "search_query: " : "search_document: ";
  if (/\be5\b|multilingual-e5|e5-/.test(m)) return kind === "query" ? "query: " : "passage: ";
  return "";
}

export const EMBED_BATCH = 32;

export function createEmbedder(choice: ModelChoice, providers: ProviderConfig[], fetchFn: typeof fetch = fetch): Embedder {
  const p: ProviderConfig = providers.find((x) => x.id === choice.provider)
    ?? (choice.provider === "ollama" ? { id: "ollama", kind: "openai-compatible" } : (() => { throw new Error(`unknown embed provider '${choice.provider}'`); })());
  if (p.kind !== "openai-compatible") throw new Error(`embed provider '${p.id}' must be openai-compatible (got ${p.kind})`);
  const base = defaultBaseURL(p).replace(/\/+$/, "");
  const native = isOllama(p);
  const url = native ? base.replace(/\/v\d+$/, "") + "/api/embed" : v1Base(base) + "/embeddings";
  let dims: number | null = null;

  async function batch(input: string[]): Promise<Float32Array[]> {
    const r = await fetchFn(url, { method: "POST", headers: authHeaders(p), body: JSON.stringify({ model: choice.model, input, ...(native ? { truncate: true } : {}) }) });
    if (!r.ok) throw new Error(`embed ${p.id}/${choice.model} ${r.status}: ${clip(await r.text(), 300)}`);
    const j: any = await r.json();
    const vecs: number[][] = native ? j.embeddings : [...(j.data ?? [])].sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0)).map((d: any) => d.embedding);
    if (!Array.isArray(vecs) || vecs.length !== input.length) throw new Error(`embed ${p.id}/${choice.model}: expected ${input.length} vectors, got ${vecs?.length}`);
    return vecs.map((v) => Float32Array.from(v));
  }

  return {
    id: `${p.id}:${choice.model}`,
    get dims() { return dims; },
    async embed(texts, kind) {
      const prefix = embedPrefix(choice.model, kind);
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH) out.push(...(await batch(texts.slice(i, i + EMBED_BATCH).map((t) => prefix + (t || " ")))));
      if (out.length) {
        const d = out[0].length;
        if (dims !== null && d !== dims) throw new Error(`embed ${p.id}/${choice.model}: dims changed ${dims} → ${d}`);
        dims = d;
      }
      return out;
    },
  };
}
