// Live checks against local Ollama. Skipped unless Ollama answers AND can actually load the models.
import { expect, test } from "bun:test";
import { createEmbedder } from "../src/embed.ts";
import { OpenAIBrain } from "../src/openai.ts";
import { runBakeoff } from "../src/bakeoff.ts";
import { loadLegacyMemories } from "../scripts/legacy.ts";
import { collect, fakeCore, mem } from "./fakes.ts";

const OLLAMA = "http://127.0.0.1:11434";
const providers = [{ id: "ollama", kind: "openai-compatible" as const, baseURL: OLLAMA }];
const EMBED = "qwen3-embedding:0.6b";
const CHAT = "hf.co/unsloth/gemma-4-12b-it-GGUF:Q5_K_M";

async function canEmbed(model: string): Promise<boolean> {
  try {
    const r = await fetch(`${OLLAMA}/api/embed`, { method: "POST", body: JSON.stringify({ model, input: ["probe"] }), signal: AbortSignal.timeout(60000) });
    return r.ok;
  } catch { return false; }
}
async function hasModel(model: string): Promise<boolean> {
  try { const j: any = await (await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2000) })).json(); return j.models.some((m: any) => m.name === model); }
  catch { return false; }
}

const embedOk = await canEmbed(EMBED);
const chatOk = embedOk && process.env.HIFZ_LIVE_CHAT === "1" && (await hasModel(CHAT));

test.skipIf(!embedOk)("live: qwen3-embedding via Ollama native API", async () => {
  const e = createEmbedder({ provider: "ollama", model: EMBED }, providers);
  const [a, b] = await e.embed(["Jobs route through Postgres.", "Signup uses magic links."], "document");
  expect(e.dims).toBe(a.length);
  expect(a.length).toBeGreaterThan(100);
  expect(b.length).toBe(a.length);
}, 120000);

test.skipIf(!embedOk)("live: mini bake-off on 20 legacy memories", async () => {
  const memories = await loadLegacyMemories(new URL("../../../tasks/legacy/memories.jsonl", import.meta.url).pathname, { status: "active", limit: 20 });
  const [r] = await runBakeoff({ memories, embedders: [createEmbedder({ provider: "ollama", model: EMBED }, providers)] });
  expect(r.recallAt5).toBeGreaterThan(0.5);
}, 300000);

// Opt-in (HIFZ_LIVE_CHAT=1): slow; gemma-4-12b has no tool calling in Ollama, so this exercises the retrieve fallback.
test.skipIf(!chatOk)("live: gemma ask falls back to retrieve-then-answer and cites", async () => {
  const core = fakeCore([mem("m12", "Jobs route through Postgres because its row locks are the cheapest at our scale.", { key: "jobs-queue" })]);
  const evs = await collect(new OpenAIBrain(providers[0]).ask({ q: "Which queue do jobs route through, and why?", model: CHAT }, { core, mcpCommand: [] }));
  const done = evs.find((e) => e.type === "done");
  expect(done).toBeDefined();
  expect(evs.find((e) => e.type === "citations")).toMatchObject({ ids: expect.arrayContaining(["m12"]) });
}, 600000);
