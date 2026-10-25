// Live embedding bake-off against local Ollama on legacy memories.
// Usage: bun packages/brains/scripts/bakeoff.ts [jsonl] [n] [model...]
import { createEmbedder } from "../src/embed.ts";
import { deriveQueries, runBakeoff } from "../src/bakeoff.ts";
import { loadLegacyMemories } from "./legacy.ts";

const [path = "tasks/legacy/memories.jsonl", n = "60", ...models] = process.argv.slice(2);
const want = models.length ? models : ["qwen3-embedding:0.6b", "embeddinggemma"];
const tags: string[] = await fetch("http://127.0.0.1:11434/api/tags").then((r) => r.json()).then((j: any) => j.models.map((m: any) => m.name)).catch(() => []);
if (!tags.length) { console.error("ollama not reachable on 127.0.0.1:11434"); process.exit(1); }
const installed = (m: string) => tags.some((t) => t === m || t === m + ":latest");
if (!models.length && installed("nomic-embed-text")) want.push("nomic-embed-text");
const memories = await loadLegacyMemories(path, { status: "active", limit: Number(n) });
const providers = [{ id: "ollama", kind: "openai-compatible" as const, baseURL: "http://127.0.0.1:11434" }];
const embedders = want.filter(installed).map((model) => createEmbedder({ provider: "ollama", model }, providers));
for (const e of embedders) await e.embed(["warmup"], "document"); // load model weights outside the timing
const queries = deriveQueries(memories);
console.log(`${memories.length} memories; sample queries:`, queries.slice(0, 5).map((q) => `${q.id}: ${q.q}`));
const res = await runBakeoff({ memories, embedders, queries });
console.log("\n| embedder | dims | recall@5 | MRR | ms/doc |\n|---|---|---|---|---|");
for (const r of res) console.log(`| ${r.embedder} | ${embedders.find((e) => e.id === r.embedder)!.dims} | ${r.recallAt5.toFixed(3)} | ${r.mrr.toFixed(3)} | ${r.msPerDoc.toFixed(1)} |`);
