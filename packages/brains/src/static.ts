// Built-in embedder: Model2Vec static embeddings (default minishlab/potion-retrieval-32M: 512 dims, ~130 MB, MIT;
// retrieval-tuned, clearly better at memory recall than potion-base-8M, which stays available as a ~30 MB option).
// Pure TypeScript (BERT WordPiece tokenizer + mean of token vectors), so it runs inside the single hifz binary on
// every OS with no native code, no server and no API key. Weights download once into $HIFZ_HOME/models/.
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import type { Embedder } from "@hifz/core";

export const BUILTIN_PROVIDER = "builtin";
export const STATIC_DEFAULT = "minishlab/potion-retrieval-32M";
const MAX_TOKENS = 512; // model2vec's encode() default

// pinned revision + hashes for the default model; other repos download from main unverified (user's choice)
const PINNED: Record<string, { rev: string; sha256: Record<string, string> }> = {
  "minishlab/potion-retrieval-32M": {
    rev: "6fc8051fab2a1e0ee76689cf08c853792ac285e7",
    sha256: {
      "config.json": "63c00d90824c832c04ec1d02b6a983fb90489bf049f29fbff15ba481b8a432ee",
      "tokenizer.json": "7d75cbc54318138807c401b0f0c9721117c628b39de8e8e0edb6cb17e0ee7d18",
      "model.safetensors": "07609e5bd33aad37900b3fd62f4ec96f6daec88ca4d46b9d8b928bfababf6ea0",
    },
  },
  "minishlab/potion-base-8M": {
    rev: "bf8b056651a2c21b8d2565580b8569da283cab23",
    sha256: {
      "config.json": "2a6ac0e9aaa356a68a5688070db78fc3a464fefe85d2f06a1905ce3718687553",
      "tokenizer.json": "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50",
      "model.safetensors": "f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2",
    },
  },
};
const FILES = ["config.json", "tokenizer.json", "model.safetensors"];

export const modelDir = (home: string, repo: string) => join(home, "models", repo.replace(/[^\w.-]+/g, "__"));

/** Download the model files that are missing (verified against pinned hashes when known). */
export async function ensureStaticModel(dir: string, repo: string, fetchFn: typeof fetch = fetch): Promise<void> {
  if (FILES.every((f) => existsSync(join(dir, f)))) return;
  mkdirSync(dir, { recursive: true });
  const pin = PINNED[repo];
  for (const f of FILES) {
    const dest = join(dir, f);
    if (existsSync(dest)) continue;
    const url = `https://huggingface.co/${repo}/resolve/${pin?.rev ?? "main"}/${f}`;
    const r = await fetchFn(url, { redirect: "follow" });
    if (!r.ok) throw new Error(`download ${url}: HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const want = pin?.sha256[f];
    if (want) {
      const got = createHash("sha256").update(buf).digest("hex");
      if (got !== want) throw new Error(`download ${url}: sha256 mismatch (got ${got})`);
    }
    writeFileSync(dest + ".part", buf);
    renameSync(dest + ".part", dest);
  }
}

// ---------- BERT WordPiece (tokenizers' BertNormalizer + BertPreTokenizer + WordPiece) ----------
const isCjk = (c: number) =>
  (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x20000 && c <= 0x2a6df) || (c >= 0x2a700 && c <= 0x2b73f) ||
  (c >= 0x2b740 && c <= 0x2b81f) || (c >= 0x2b820 && c <= 0x2ceaf) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x2f800 && c <= 0x2fa1f);
const isPunct = (ch: string, c: number) => (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126) || /\p{P}/u.test(ch);
const isControl = (ch: string) => ch !== "\t" && ch !== "\n" && ch !== "\r" && /[\p{Cc}\p{Cf}]/u.test(ch);

export class WordPiece {
  private vocab: Map<string, number>;
  readonly unk: number;
  constructor(tokenizerJson: any) {
    const m = tokenizerJson?.model;
    if (m?.type !== "WordPiece") throw new Error(`static embedder: expected a WordPiece tokenizer, got ${m?.type}`);
    this.vocab = new Map(Object.entries(m.vocab as Record<string, number>));
    this.unk = this.vocab.get(m.unk_token ?? "[UNK]") ?? -1;
    this.prefix = m.continuing_subword_prefix ?? "##";
    this.maxChars = m.max_input_chars_per_word ?? 100;
    const n = tokenizerJson.normalizer ?? {};
    this.lower = n.lowercase !== false;
    this.strip = n.strip_accents ?? this.lower; // tokenizers: strip_accents defaults to lowercase
  }
  private prefix: string;
  private maxChars: number;
  private lower: boolean;
  private strip: boolean;

  normalize(text: string): string {
    let out = "";
    for (const ch of text) {
      const c = ch.codePointAt(0)!;
      if (c === 0 || c === 0xfffd || isControl(ch)) continue;
      if (/\s/u.test(ch)) out += " ";
      else if (isCjk(c)) out += ` ${ch} `;
      else out += ch;
    }
    if (this.strip) out = out.normalize("NFD").replace(/\p{Mn}/gu, "");
    return this.lower ? out.toLowerCase() : out;
  }

  words(text: string): string[] {
    const out: string[] = [];
    for (const w of this.normalize(text).split(" ")) {
      if (!w) continue;
      let cur = "";
      for (const ch of w) {
        if (isPunct(ch, ch.codePointAt(0)!)) { if (cur) out.push(cur); out.push(ch); cur = ""; }
        else cur += ch;
      }
      if (cur) out.push(cur);
    }
    return out;
  }

  /** token ids without special tokens; unknown words become [UNK] */
  encode(text: string): number[] {
    const ids: number[] = [];
    for (const w of this.words(text)) {
      const chars = [...w];
      if (chars.length > this.maxChars) { ids.push(this.unk); continue; }
      const pieces: number[] = [];
      let start = 0, bad = false;
      while (start < chars.length) {
        let end = chars.length, id: number | undefined;
        while (start < end) {
          const sub = (start > 0 ? this.prefix : "") + chars.slice(start, end).join("");
          id = this.vocab.get(sub);
          if (id !== undefined) break;
          end--;
        }
        if (id === undefined) { bad = true; break; }
        pieces.push(id);
        start = end;
      }
      if (bad) ids.push(this.unk); else ids.push(...pieces);
    }
    return ids;
  }
}

// ---------- safetensors (one F32 matrix) ----------
// memory-mapped: only the rows of tokens actually seen get paged in, so the daemon doesn't hold the whole table
function readMatrix(file: string): { data: Float32Array; rows: number; dims: number } {
  let buf: Buffer;
  try { const m = Bun.mmap(file, { shared: false }); buf = Buffer.from(m.buffer, m.byteOffset, m.byteLength); } catch { buf = readFileSync(file); }
  const n = Number(buf.readBigUInt64LE(0));
  const header = JSON.parse(buf.subarray(8, 8 + n).toString("utf8"));
  const key = "embeddings" in header ? "embeddings" : Object.keys(header).find((k) => k !== "__metadata__");
  const t = key && header[key];
  if (!t || t.dtype !== "F32" || t.shape?.length !== 2) throw new Error(`static embedder: ${file}: expected one F32 matrix`);
  const [a, b] = t.data_offsets as [number, number];
  const start = buf.byteOffset + 8 + n + a, len = b - a;
  // safetensors pads the header to 8 bytes, so the data is aligned for a zero-copy view; copy only if a file isn't
  const data = start % 4 === 0 ? new Float32Array(buf.buffer, start, len / 4) : new Float32Array(buf.buffer.slice(start, start + len));
  return { data, rows: t.shape[0], dims: t.shape[1] };
}

export interface StaticModel { dims: number; tokenizer: WordPiece; embed(text: string): Float32Array }

export function loadStaticModel(dir: string): StaticModel {
  const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  const tokenizer = new WordPiece(JSON.parse(readFileSync(join(dir, "tokenizer.json"), "utf8")));
  const { data, rows, dims } = readMatrix(join(dir, "model.safetensors"));
  const normalize = cfg.normalize !== false;
  return {
    dims, tokenizer,
    embed(text) {
      const v = new Float32Array(dims);
      const ids = tokenizer.encode(text).filter((i) => i !== tokenizer.unk && i >= 0 && i < rows).slice(0, MAX_TOKENS);
      for (const id of ids) for (let d = 0, o = id * dims; d < dims; d++) v[d] += data[o + d]!;
      if (ids.length) for (let d = 0; d < dims; d++) v[d] /= ids.length;
      if (normalize) {
        let s = 0;
        for (let d = 0; d < dims; d++) s += v[d]! * v[d]!;
        const norm = Math.sqrt(s);
        if (norm > 0) for (let d = 0; d < dims; d++) v[d] /= norm;
      }
      return v;
    },
  };
}

// one copy per model dir: the daemon's background indexer and core's search share it
const shared = new Map<string, { loading: Promise<StaticModel> | null; loaded: StaticModel | null }>();

/** Embedder over a Model2Vec model; downloads it on first use. */
export function createStaticEmbedder(o: { home: string; model?: string; fetchFn?: typeof fetch }): Embedder {
  const repo = o.model || STATIC_DEFAULT, dir = modelDir(o.home, repo);
  if (!shared.has(dir)) shared.set(dir, { loading: null, loaded: null });
  const m = shared.get(dir)!;
  const get = () => (m.loading ??= ensureStaticModel(dir, repo, o.fetchFn).then(() => (m.loaded = loadStaticModel(dir)))
    .catch((e) => { m.loading = null; throw e; }));
  let dims: number | null = null;
  return {
    id: `${BUILTIN_PROVIDER}:${repo}`,
    get dims() { return dims; },
    async embed(texts, kind) {
      // a search must not wait for the first-run download: start it and let the caller fall back to keyword search
      if (kind === "query" && !m.loaded) {
        // on disk already: loading takes a few ms, do it now; otherwise start the download and let search use keywords
        if (FILES.every((f) => existsSync(join(dir, f)))) m.loaded = loadStaticModel(dir);
        else { get().catch(() => {}); throw new Error(`embedder ${repo} is still downloading`); }
      }
      const model = m.loaded ?? (await get());
      dims = model.dims;
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i++) {
        out.push(model.embed(texts[i] ?? ""));
        if (i % 64 === 63) await new Promise((r) => setImmediate(r)); // stay responsive on big reindexes
      }
      return out;
    },
  };
}
