import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createStaticEmbedder, ensureStaticModel, loadStaticModel, modelDir, WordPiece } from "../src/static.ts";

const VOCAB = ["[PAD]", "[UNK]", "hello", "world", "un", "##believ", "##able", ",", "!", "cafe", "日", "本"];
const tokenizer = { model: { type: "WordPiece", unk_token: "[UNK]", continuing_subword_prefix: "##", max_input_chars_per_word: 100,
  vocab: Object.fromEntries(VOCAB.map((t, i) => [t, i])) }, normalizer: { type: "BertNormalizer", lowercase: true, strip_accents: null } };

// safetensors with one F32 [rows, dims] matrix: row i = one-hot at i % dims, scaled by i + 1
function safetensors(rows: number, dims: number): Buffer {
  const data = new Float32Array(rows * dims);
  for (let i = 0; i < rows; i++) data[i * dims + (i % dims)] = i + 1;
  const header = Buffer.from(JSON.stringify({ embeddings: { dtype: "F32", shape: [rows, dims], data_offsets: [0, data.byteLength] } }));
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([len, header, Buffer.from(data.buffer)]);
}
const files = (): Record<string, Buffer> => ({
  "config.json": Buffer.from(JSON.stringify({ model_type: "model2vec", normalize: true })),
  "tokenizer.json": Buffer.from(JSON.stringify(tokenizer)),
  "model.safetensors": safetensors(VOCAB.length, 4),
});

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "hifz-static-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test("wordpiece: BERT normalization, punctuation split, greedy subwords, unknown words", () => {
  const wp = new WordPiece(tokenizer);
  expect(wp.words("Hello,  WORLD!\tCafé")).toEqual(["hello", ",", "world", "!", "cafe"]); // strip_accents follows lowercase
  expect(wp.encode("unbelievable hello")).toEqual([4, 5, 6, 2]);
  expect(wp.encode("unbelievablex")).toEqual([1]); // a word that can't be fully pieced is one [UNK]
  expect(wp.encode("日本")).toEqual([10, 11]); // CJK chars split
  expect(wp.encode("hello\u0000​ world")).toEqual([2, 3]); // control/format chars dropped
});

test("static model: mean of token rows, unknown tokens skipped, L2-normalized", () => {
  const dir = tmp();
  for (const [f, b] of Object.entries(files())) writeFileSync(join(dir, f), b);
  const m = loadStaticModel(dir);
  expect(m.dims).toBe(4);
  // hello = row 2 → [0,0,3,0]; world = row 3 → [0,0,0,4]; mean [0,0,1.5,2] → normalized [0,0,.6,.8]
  const v = Array.from(m.embed("hello qqq world"));
  expect(v.map((x) => +x.toFixed(4))).toEqual([0, 0, 0.6, 0.8]);
  expect(Array.from(m.embed("zzz"))).toEqual([0, 0, 0, 0]);
});

test("embedder downloads once, queries fall back until loaded, unpinned repos skip hash checks", async () => {
  const home = tmp(), f = files();
  let calls = 0;
  const fetchFn = (async (url: string) => { calls++; return new Response(new Uint8Array(f[String(url).split("/").pop()!]!)); }) as unknown as typeof fetch;
  const e = createStaticEmbedder({ home, model: "acme/tiny", fetchFn });
  expect(e.id).toBe("builtin:acme/tiny");
  await expect(e.embed(["hello"], "query")).rejects.toThrow("still downloading");
  const [d] = await e.embed(["hello world"], "document");
  expect(d!.length).toBe(4);
  expect(e.dims).toBe(4);
  expect((await e.embed(["hello"], "query"))[0]!.length).toBe(4);
  expect(calls).toBe(3);
  expect(existsSync(join(modelDir(home, "acme/tiny"), "model.safetensors"))).toBe(true);
  const twin = createStaticEmbedder({ home, model: "acme/tiny", fetchFn });
  expect((await twin.embed(["hello"], "query"))[0]!.length).toBe(4); // shares the loaded model
  expect(calls).toBe(3);
  // a fresh process (empty in-memory cache) with the model on disk answers its first query
  const other = mkdtempSync(join(tmpdir(), "hifz-static-")); dirs.push(other);
  const dir2 = modelDir(other, "acme/tiny");
  await ensureStaticModel(dir2, "acme/tiny", fetchFn);
  expect((await createStaticEmbedder({ home: other, model: "acme/tiny", fetchFn }).embed(["hello"], "query"))[0]!.length).toBe(4);
});

test("pinned default model rejects a tampered download", async () => {
  const dir = tmp();
  const fetchFn = (async () => new Response("not the model")) as unknown as typeof fetch;
  await expect(ensureStaticModel(dir, "minishlab/potion-base-8M", fetchFn)).rejects.toThrow("sha256 mismatch");
  expect(existsSync(join(dir, "config.json"))).toBe(false);
  const bad = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  await expect(ensureStaticModel(tmp(), "acme/x", bad)).rejects.toThrow("HTTP 404");
});

// HIFZ_TEST_MODEL_DIR = a downloaded potion-base-8M, plus ref.json written by model2vec (texts, ids, emb[:6])
const REF = process.env.HIFZ_TEST_MODEL_DIR;
test.skipIf(!REF)("parity with the model2vec reference implementation", async () => {
  const ref = await Bun.file(join(REF!, "ref.json")).json();
  const m = loadStaticModel(REF!);
  ref.texts.forEach((t: string, i: number) => {
    expect(m.tokenizer.encode(t)).toEqual(ref.ids[i]);
    Array.from(m.embed(t).slice(0, 6)).forEach((x, j) => expect(Math.abs(x - ref.emb[i][j])).toBeLessThan(1e-5));
  });
});

