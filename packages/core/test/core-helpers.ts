// shared fixtures for core-index tests: in-memory VaultStore / InboxStore fakes, temp dirs, fake embedder
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { defaultConfig } from "../src/config.ts";
import { createCore, type Core } from "../src/core.ts";
import type { Embedder, HifzConfig, InboxItem, InboxStore, Memory, VaultOp, VaultStore } from "../src/types.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

export const tmp = (p = "hifz-test-") => realpathSync(mkdtempSync(join(tmpdir(), p)));
export const rm = (d: string) => rmQuiet(d);

export function files(root: string, tree: Record<string, string>) {
  for (const [rel, body] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
}

export function gitRepo(dir: string, commits: string[]) {
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  g("init", "-q");
  for (const [i, msg] of commits.entries()) {
    writeFileSync(join(dir, `f${i}.txt`), msg);
    g("add", "-A");
    g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg);
  }
}

export class FakeVault implements VaultStore {
  files = new Map<string, Memory>();
  saves: { ids: string[]; op: VaultOp }[] = [];
  pending: string[] = [];
  commits: string[] = [];
  private n = 0;
  constructor(readonly root: string) {}
  read(id: string) { const m = this.files.get(id); return m ? structuredClone(m) : null; }
  all() { return [...this.files.values()].map((m) => structuredClone(m)); }
  save(ms: Memory[], op: VaultOp) { for (const m of ms) this.files.set(m.id, structuredClone(m)); this.saves.push({ ids: ms.map((m) => m.id), op }); }
  newId() { return "m" + (++this.n).toString(36) + "x"; }
  changedSinceCommit() { return [...this.pending]; }
  commitPending(msg: string) { this.commits.push(msg); this.pending = []; }
  handEdit(m: Memory) { this.files.set(m.id, structuredClone(m)); this.pending.push(m.id); }
}

export class FakeInbox implements InboxStore {
  items: InboxItem[] = [];
  list() { return this.items; }
  add(xs: Omit<InboxItem, "id" | "created">[]) { const out = xs.map((x, i) => ({ ...x, id: "i" + i, created: "2026-01-01T00:00:00Z" })); this.items.push(...out); return out; }
  remove(id: string) { const i = this.items.findIndex((x) => x.id === id); return i >= 0 ? this.items.splice(i, 1)[0] : null; }
}

// legacy write() secret regex
export const fakeCheckSecret = (t: string) =>
  /-----BEGIN|sk-[A-Za-z0-9]{20}|ghp_[A-Za-z0-9]{20}|"secretKey"|private[_ ]?key\s*[:=]/i.test(t) ? "api key / private key" : null;

export function testConfig(home: string, over: Partial<HifzConfig> = {}): HifzConfig {
  return { ...defaultConfig(home), ...over, discovery: { ...defaultConfig(home).discovery, ...(over.discovery ?? {}) } };
}

export function makeCore(home: string, over: Partial<HifzConfig> = {}, vault = new FakeVault(join(home, "vault"))): { core: Core; vault: FakeVault } {
  const core = createCore({ config: testConfig(home, over), vault, inbox: new FakeInbox(), checkSecret: fakeCheckSecret });
  return { core, vault: vault as FakeVault };
}

export function mem(p: Partial<Memory> & { id: string; body: string }): Memory {
  return { project: "*", area: "", kind: "fact", key: "", status: "active", tags: [], supersedes: null, links: [], source: {},
    created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z", ...p };
}

// deterministic bag-of-words embedder with a synonym table, so "automobile" ≈ "car" without sharing a token
const SYN: Record<string, string> = { automobile: "car", vehicle: "car", cars: "car", feline: "cat", kitten: "cat" };
export class FakeEmbedder implements Embedder {
  readonly id: string;
  dims: number | null = null;
  calls: { n: number; kind: string }[] = [];
  constructor(id = "fake:bow", private size = 64) { this.id = id; }
  async embed(texts: string[], kind: "query" | "document") {
    this.calls.push({ n: texts.length, kind });
    this.dims = this.size;
    return texts.map((t) => {
      const v = new Float32Array(this.size);
      for (let w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        w = SYN[w] ?? w;
        let h = 2166136261;
        for (const c of w) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
        v[(h >>> 0) % this.size] += 1;
      }
      return v;
    });
  }
}
