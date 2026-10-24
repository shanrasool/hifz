import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { openDb } from "../src/db.ts";
import { discover, Projects } from "../src/scope.ts";
import { rm, testConfig, tmp } from "./core-helpers.ts";

const dirs: string[] = [];
const d = () => { const x = tmp("hifz-scope-"); dirs.push(x); return x; };
afterAll(() => dirs.forEach(rm));
const mk = (...p: string[]) => { mkdirSync(join(...p), { recursive: true }); return join(...p); };

describe("discovery + scope", () => {
  test("discovers direct children with a marker, slugifies, resolves collisions", () => {
    const work = d(), other = d(), home = d();
    mk(work, "Proof of War", ".git");
    mk(work, "app", ".git");
    mk(work, "no-marker", "docs");
    mk(work, "node_modules", "x", ".git");
    mk(work, "deep", "nested", ".git"); // only direct children count
    mk(other, "App", ".git");
    mk(other, "proof-of-war", ".git");
    mk(other, "pkg");
    writeFileSync(join(other, "pkg", "package.json"), "{}");
    const cfg = testConfig(home, { discovery: { auto: true, roots: [work, other], markers: [".git", "package.json"] },
      projects: { app: { path: mk(home, "explicit-app") } } });
    expect(discover(cfg).map((p) => p.name).sort()).toEqual(["app", "app", "pkg", "proof-of-war", "proof-of-war"]);
    const ps = new Projects(cfg, openDb(":memory:"));
    const byRoot = Object.fromEntries(ps.all().map((p) => [p.root, p]));
    expect(byRoot[join(home, "explicit-app")]).toMatchObject({ name: "app", discovered: false });
    const names = ps.all().map((p) => p.name).sort();
    expect(names).toEqual(["app", "app-2", "app-3", "pkg", "proof-of-war", "proof-of-war-2"]);
    expect(ps.all().find((p) => p.root === join(work, "Proof of War"))!.discovered).toBe(true);
    expect(ps.all()[0].docGlobs).toEqual(["**/*.md", "**/*.mdx"]);
  });

  test("auto=false disables discovery", () => {
    const work = d();
    mk(work, "a", ".git");
    expect(discover(testConfig(d(), { discovery: { auto: false, roots: [work], markers: [".git"] } }))).toEqual([]);
  });

  test("scopeOf: area = first-level dir, files at root have no area, nested project wins, outside = empty", () => {
    const home = d(), root = mk(home, "proj");
    mk(root, "web", "src");
    writeFileSync(join(root, "README.md"), "x");
    const inner = mk(root, "libs", "inner");
    const ps = new Projects(testConfig(home, { projects: { proj: { path: root }, inner: { path: inner } } }), openDb(":memory:"));
    expect(ps.scopeOf(root)).toEqual({ project: "proj", area: "" });
    expect(ps.scopeOf(join(root, "web", "src"))).toEqual({ project: "proj", area: "web" });
    expect(ps.scopeOf(join(root, "README.md"))).toEqual({ project: "proj", area: "" });
    expect(ps.scopeOf(join(inner, "x"))).toEqual({ project: "inner", area: "" });
    expect(ps.scopeOf(join(root + "-sibling"))).toEqual({ project: "", area: "" });
    expect(ps.scopeOf(home)).toEqual({ project: "", area: "" });
  });

  test("scopeOf resolves symlinks", () => {
    const home = d(), root = mk(home, "real");
    mk(root, "api");
    symlinkSync(root, join(home, "link"));
    const ps = new Projects(testConfig(home, { projects: { real: { path: join(home, "link") } } }), openDb(":memory:"));
    expect(ps.scopeOf(join(root, "api"))).toEqual({ project: "real", area: "api" });
  });

  test("registerCwd: nearest marker ancestor, persisted, collisions suffixed", () => {
    const home = d(), dbPath = join(home, "index.db");
    const a = mk(home, "x", "My Tool"), b = mk(home, "y", "my-tool");
    mk(a, ".git"); mk(b, ".git");
    const deep = mk(a, "src", "lib");
    const cfg = testConfig(home);
    let ps = new Projects(cfg, openDb(dbPath));
    expect(ps.scopeOf(deep)).toEqual({ project: "", area: "" });
    expect(ps.registerCwd(deep)).toMatchObject({ name: "my-tool", root: a, discovered: true });
    expect(ps.registerCwd(b)!.name).toBe("my-tool-2");
    expect(ps.registerCwd(deep)!.name).toBe("my-tool"); // idempotent
    expect(ps.registerCwd(mk(home, "nomarker"))).toBeNull();
    expect(ps.scopeOf(deep)).toEqual({ project: "my-tool", area: "src" });
    ps = new Projects(cfg, openDb(dbPath)); // reopen: persisted
    expect(ps.all().map((p) => p.name)).toEqual(["my-tool", "my-tool-2"]);
  });
});
