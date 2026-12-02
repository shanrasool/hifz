import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { chunkMd, MAX_CHUNK } from "../src/indexer.ts";
import { ftsQuery, rrf } from "../src/search.ts";
import type { SearchHit } from "../src/types.ts";
import { FakeEmbedder, files, gitRepo, makeCore, rm, tmp } from "./core-helpers.ts";

describe("chunkMd", () => {
  test("heading stack, line numbers, fences, no empty chunks", () => {
    const md = "intro text\n# A\nbody a\n## B\nbody b\n```\n# not a heading\n```\n### C\nbody c\n# D\n\n## E\ne";
    const cs = chunkMd(md);
    expect(cs.map((c) => [c.heading, c.line])).toEqual([["", 1], ["A", 2], ["A > B", 4], ["A > B > C", 9], ["D", 11], ["D > E", 13]]);
    expect(cs[2].body).toContain("# not a heading");
    expect(cs[1].body).toBe("# A\nbody a");
  });
  test("oversized sections split on blank lines with correct start lines", () => {
    const para = (i: number) => `para ${i} ` + "x".repeat(700);
    const md = "# Big\n" + [0, 1, 2, 3].map(para).join("\n\n");
    const cs = chunkMd(md);
    expect(cs.length).toBe(2);
    expect(cs.every((c) => c.body.length <= MAX_CHUNK && c.heading === "Big")).toBe(true);
    expect(cs[0].line).toBe(1);
    expect(cs[1].body.startsWith("para 2")).toBe(true);
    expect(cs[1].line).toBe(6);
  });
  test("ftsQuery", () => {
    expect(ftsQuery("postgres jobs-wave a", "AND")).toBe('"postgres"* AND "jobs"* AND "wave"*');
    expect(ftsQuery("!!", "OR")).toBe("");
  });
});

describe("index + keyword search", () => {
  let home: string, work: string, alpha: string, beta: string;
  let core: ReturnType<typeof makeCore>["core"];
  const ids = (hs: SearchHit[]) => hs.map((h) => h.id);
  const section = (n: number) => `## Postgres ${n}\npostgres jobs rollout notes number ${n}`;

  beforeAll(() => {
    home = tmp("hifz-search-"); work = join(home, "work");
    alpha = join(work, "alpha"); beta = join(work, "beta");
    gitRepo(alpha, ["init alpha", "add postgres jobs docs"]);
    gitRepo(join(alpha, "sub"), ["sub repo zeppelin commit"]);
    files(alpha, {
      "README.md": "# Alpha\nintro about widgets\n## Setup\ninstall the widget toolkit",
      "web/docs/jobs.md": "# Jobs\n" + [1, 2, 3, 4, 5].map(section).join("\n"),
      "copy1/guide.md": "# Guide\n## Shared\nthe quokka section text is identical",
      "copy2/guide.md": "# Guide\n## Shared\nthe quokka section text is identical",
      "secret-notes.md": "# s\nquokka secret",
      "deploy.keypair.md": "# k\nquokka",
      "node_modules/pkg/README.md": "# n\nquokka",
      ".hidden/x.md": "# h\nquokka",
      ".scratch/s.md": "# Scratch\nwombat scratch notes",
      "old/legacy.md": "# Old\nwombat old",
      "notes.txt": "wombat txt",
      "web/page.MDX": "# Page\nwombat mdx upper",
    });
    writeFileSync(join(alpha, "big.md"), "# big\nwombat " + "y ".repeat(210_000));
    files(beta, { "README.md": "# Beta\npostgres jobs on beta" });
    gitRepo(beta, ["beta init"]);
    ({ core } = makeCore(home, { discovery: { auto: true, roots: [work], markers: [".git"] }, projects: {} }));
    // exclude via config needs an explicit project entry; emulate by reconfiguring alpha
    core.shutdown();
    ({ core } = makeCore(home, { discovery: { auto: true, roots: [work], markers: [".git"] }, projects: { alpha: { path: alpha, exclude: ["old"] } } }));
  });
  afterAll(() => { core.shutdown(); rm(home); });

  test("reindex walks docs, skips secrets/skipDirs/hidden/excluded/oversized, indexes git logs", () => {
    const r = core.reindex();
    expect(r.changed).toBeGreaterThan(0);
    const ps = core.projects();
    expect(ps.map((p) => p.name).sort()).toEqual(["alpha", "beta"]);
    const docs = (q: string) => core.search(q, { limit: 50 });
    return Promise.all([docs("quokka"), docs("wombat"), docs("zeppelin"), docs("postgres")]).then(([q, w, z, ph]) => {
      expect((q[0] as any).path).toMatch(/^copy[12]\/guide\.md$/);
      expect(q.length).toBe(1); // copy2 is a duplicate section; secret/hidden/node_modules never indexed
      const wp = w.map((h) => (h as any).path).sort();
      expect(wp).toEqual([".scratch/s.md", "web/page.MDX"]); // old/ excluded, .txt and big.md skipped
      expect(z[0]).toMatchObject({ type: "chunk", project: "alpha", area: "sub", path: "git:alpha/sub", heading: "git log alpha/sub" });
      expect(ph.some((h) => h.type === "chunk" && h.path === "git:alpha")).toBe(true);
    });
  });

  test("incremental reindex: unchanged files skipped, edits and deletions picked up", () => {
    expect(core.reindex().changed).toBe(0);
    writeFileSync(join(alpha, "README.md"), "# Alpha\nnow about narwhals");
    utimesSync(join(alpha, "README.md"), new Date(), new Date(Date.now() + 5000));
    rm(join(alpha, ".scratch"));
    const r = core.reindex({ project: "alpha" });
    expect(r.changed).toBe(1);
    expect(r.removed).toBe(1);
    return core.search("narwhals").then((h) => expect(h.length).toBe(1));
  });

  test("max 2 chunks per file", async () => {
    const hs = await core.search("postgres rollout", { limit: 50 });
    expect(hs.filter((h) => h.type === "chunk" && h.path === "web/docs/jobs.md").length).toBe(2);
  });

  test("AND first, OR fallback only when < 3 hits", async () => {
    expect(await core.search("toolkit xylophone")).toEqual([]); // README rewritten, no match at all
    const hs = await core.search("narwhals xylophone"); // AND: 0 → OR: README
    expect(hs.length).toBe(1);
    core.write({ kind: "fact", project: "alpha", body: "postgres jobs alpha one" });
    core.write({ kind: "fact", project: "alpha", body: "postgres jobs alpha two" });
    core.write({ kind: "fact", project: "alpha", body: "postgres jobs alpha three" });
    core.write({ kind: "fact", project: "alpha", body: "postgres only, no second token" });
    const and = await core.search("postgres jobs", { docs: false });
    expect(and.length).toBe(3); // ≥3 AND hits → no OR expansion
    const few = await core.search("postgres jobs three", { docs: false });
    expect(few.length).toBe(4); // 1 AND hit → OR adds the rest, AND hit first
    expect((few[0] as any).body).toContain("three");
  });

  test("scope boosts: area > project > other, global * boost", async () => {
    const a = core.write({ kind: "fact", project: "alpha", area: "web", body: "kestrel migration plan" }).id;
    const b = core.write({ kind: "fact", project: "beta", body: "kestrel migration plan" }).id;
    const c = core.write({ kind: "fact", project: "alpha", body: "kestrel migration plan" }).id;
    expect(ids(await core.search("kestrel", { here: { project: "alpha", area: "web" } }))).toEqual([a, c, b]);
    expect(ids(await core.search("kestrel", { here: { project: "beta", area: "" } }))[0]).toBe(b);
    const g = core.write({ kind: "fact", project: "*", body: "kestrel migration plan" }).id;
    expect(ids(await core.search("kestrel"))[0]).toBe(g);
    const hs = await core.search("kestrel", { project: "beta" });
    expect(ids(hs).sort()).toEqual([b, g].sort()); // project filter keeps globals
    expect(ids(await core.search("kestrel", { area: "web" }))).toEqual([a]);
  });

  test("kind filter excludes chunks; docs:false excludes chunks; limit capped at 50", async () => {
    for (let i = 0; i < 60; i++) core.write({ kind: "todo", project: "beta", body: `gannet task ${i}` });
    expect((await core.search("gannet", { limit: 500 })).length).toBe(50);
    expect((await core.search("gannet")).length).toBe(8);
    const k = await core.search("postgres", { kind: "fact", limit: 50 });
    expect(k.every((h) => h.type === "memory" && h.kind === "fact")).toBe(true);
    expect((await core.search("postgres", { docs: false, limit: 50 })).every((h) => h.type === "memory")).toBe(true);
  });

  test("superseded/closed memories are not searchable", async () => {
    const m = core.write({ kind: "fact", project: "beta", key: "osprey", body: "osprey v1" });
    core.write({ kind: "fact", project: "beta", key: "osprey", body: "osprey v2" });
    expect((await core.search("osprey")).map((h) => (h as any).body)).toEqual(["osprey v2"]);
    expect(m.superseded).toBeNull();
  });

  test("getChunk with around", async () => {
    const [h] = await core.search("Postgres 3 rollout", { limit: 1 });
    expect(h.type).toBe("chunk");
    const v = core.getChunk(h.id, 1)!;
    expect(v).toMatchObject({ id: h.id, project: "alpha", area: "web", path: "web/docs/jobs.md", abs: join(alpha, "web/docs/jobs.md"), fileChunks: 6 });
    expect(v.rows.length).toBe(3);
    const wide = core.getChunk(h.id, 99)!.rows; // around capped at 3
    expect(wide).toEqual(core.getChunk(h.id, 3)!.rows);
    expect(wide.every((r) => Math.abs(r.id - +h.id.slice(1)) <= 3)).toBe(true);
    expect(core.getChunk("c999999")).toBeNull();
    expect(core.getChunk("mabc")).toBeNull();
  });

  test("full reindex rebuilds", () => {
    const before = core.projects().find((p) => p.name === "alpha")!.counts!;
    const r = core.reindex({ full: true });
    expect(r.changed).toBeGreaterThan(0);
    expect(core.projects().find((p) => p.name === "alpha")!.counts).toEqual(before);
    expect(r.memories).toBeGreaterThan(60);
  });
});

describe("hybrid search", () => {
  let home: string;
  let core: ReturnType<typeof makeCore>["core"];
  beforeAll(() => {
    home = tmp("hifz-hybrid-");
    files(join(home, "p"), { "docs/cars.md": "# Fleet\nthe car fleet is electric now" });
    gitRepo(join(home, "p"), ["start"]);
    ({ core } = makeCore(home, { projects: { p: { path: join(home, "p") } } }));
    core.reindex();
  });
  afterAll(() => { core.shutdown(); rm(home); });

  test("no embedder → keyword; hybrid finds synonyms via vectors; RRF fuses", async () => {
    const m = core.write({ kind: "decision", project: "p", body: "we sold the old car last week" });
    for (let i = 0; i < 40; i++) core.write({ kind: "fact", project: "p", body: `filler memory ${i} about bananas` });
    expect(await core.search("automobile", { mode: "hybrid" })).toEqual([]);
    const e = new FakeEmbedder();
    const progress: [number, number][] = [];
    const n = await core.embedPending(e, (d, t) => progress.push([d, t]));
    expect(n).toBe(41 + 1 + 1); // 41 memories + doc chunk + git log chunk
    expect(e.calls.map((c) => c.n)).toEqual([32, 11]);
    expect(e.calls.every((c) => c.kind === "document")).toBe(true);
    expect(progress.at(-1)).toEqual([43, 43]);
    expect(await core.embedPending(e)).toBe(0);
    expect(await core.search("automobile")).toEqual([]); // keyword is the default mode
    expect(await core.search("automobile", { mode: "hybrid" })).toEqual([]); // embedder not set yet
    core.setEmbedder(e);
    const hs = await core.search("automobile", { mode: "hybrid", limit: 3 });
    expect(e.calls.at(-1)!.kind).toBe("query");
    expect(hs.map((h) => h.id)).toContain(m.id);
    expect(hs.some((h) => h.type === "chunk" && h.path === "docs/cars.md")).toBe(true);
    // keyword + vector agreement ranks first
    const both = await core.search("car", { mode: "hybrid" });
    expect(both[0].score).toBeGreaterThan(1 / 61);
    expect(both[0].score).toBeLessThanOrEqual((2 / 61) * 2 * 1.4); // both lists × memory weight × at most the global boost
  });

  test("vectors invalidated on body edit; new memories pending; embedder failure falls back to keyword", async () => {
    const e = new FakeEmbedder();
    await core.embedPending(e);
    const m = core.write({ kind: "fact", project: "p", body: "a kitten sleeps" });
    expect(await core.embedPending(e)).toBe(1);
    core.edit(m.id, { tags: ["x"] });
    expect(await core.embedPending(e)).toBe(0);
    core.edit(m.id, { body: "a feline sleeps" });
    expect(await core.embedPending(e)).toBe(1);
    core.setEmbedder({ id: e.id, dims: 64, embed: async () => { throw new Error("down"); } });
    expect((await core.search("feline", { mode: "hybrid" }))[0].id).toBe(m.id);
    core.setEmbedder(null);
  });

  test("hybrid: a memory only vectors find beats doc chunks both lists find", async () => {
    files(join(home, "p"), { "docs/mail.md": "# Mail\nmail provider transactional notes\n\n# Lists\nprovider mail lists, transactional too" });
    core.reindex();
    const m = core.write({ kind: "fact", project: "p", body: "Signup emails go through Postmark" });
    // the query vector is closest to the memory; doc chunks are close too, and they also match on keywords
    const vec = (t: string) => (t.includes("Postmark") ? [1, 0] : /mail|provider/.test(t) ? [0.9, 0.44] : [0, 1]);
    const e = { id: "fake:mw", dims: 2, embed: async (ts: string[], kind: string) => ts.map((t) => Float32Array.from(kind === "query" ? [1, 0] : vec(t))) };
    await core.embedPending(e);
    core.setEmbedder(e);
    const hs = await core.search("transactional mail provider", { mode: "hybrid", here: { project: "p", area: "" } });
    expect(hs.some((h) => h.type === "chunk")).toBe(true);
    expect(hs[0]!.id).toBe(m.id);
    core.setEmbedder(null);
  });

  test("rrf", () => {
    const h = (id: string) => ({ score: 0, hit: { type: "memory", id } as any });
    const out = rrf([[h("a"), h("b")], [h("b"), h("c")]]);
    expect(out.map((x) => x.hit.id)).toEqual(["b", "a", "c"]);
    expect(out[0].score).toBeCloseTo(1 / 62 + 1 / 61, 10);
  });
});
