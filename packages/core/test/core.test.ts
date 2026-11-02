import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "path";
import { HifzError } from "../src/types.ts";
import { FakeVault, makeCore, mem, rm, tmp } from "./core-helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach(rm));
let core: ReturnType<typeof makeCore>["core"], vault: FakeVault, home: string;
beforeEach(() => {
  home = tmp("hifz-core-"); dirs.push(home);
  ({ core, vault } = makeCore(home));
});
const here = { project: "ghost", area: "perps" };
const err = (f: () => unknown) => { try { f(); } catch (e) { return e as HifzError; } throw new Error("did not throw"); };

describe("write", () => {
  test("validation: kind, empty body, project name", () => {
    expect(err(() => core.write({ kind: "nope" as any, body: "x" }))).toMatchObject({ code: "bad_input", message: expect.stringContaining("bad kind") });
    expect(err(() => core.write({ kind: "fact", body: "   " }))).toMatchObject({ code: "bad_input", message: "empty body" });
    expect(err(() => core.write({ kind: "fact", body: "x", project: "../etc" })).code).toBe("bad_input");
    expect(vault.saves).toEqual([]);
  });

  test("secret refusal (body, key, tags) via deps.checkSecret", () => {
    for (const input of [
      { kind: "fact" as const, body: "token sk-abcdefghijklmnopqrstuvwxyz123" },
      { kind: "fact" as const, body: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { kind: "fact" as const, body: "fine", key: "ghp_abcdefghijklmnopqrstuvwxyz" },
      { kind: "fact" as const, body: "fine", tags: "private_key: abc" },
    ]) {
      const e = err(() => core.write(input));
      expect(e).toBeInstanceOf(HifzError);
      expect(e.code).toBe("secret");
    }
    expect(vault.saves).toEqual([]);
  });

  test("defaults: project/area from scope, prefs+feedback global, no scope → *", () => {
    const a = core.write({ kind: "decision", body: " use phoenix ", tags: "perps, phoenix ,", source: { agent: "claude", via: "mcp" } }, here).memory;
    expect(a).toMatchObject({ project: "ghost", area: "perps", key: "", status: "active", tags: ["perps", "phoenix"], body: "use phoenix", supersedes: null,
      source: { agent: "claude", via: "mcp" } });
    expect(a.id).toMatch(/^m[0-9a-z]{1,12}$/);
    expect(a.created).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(core.write({ kind: "preference", body: "terse" }, here).memory).toMatchObject({ project: "*", area: "" });
    expect(core.write({ kind: "feedback", body: "no emojis" }, here).memory.project).toBe("*");
    expect(core.write({ kind: "fact", body: "x" }).memory.project).toBe("*");
    expect(core.write({ kind: "fact", body: "x", project: "other" }, here).memory.area).toBe(""); // area only inherited in own project
    expect(core.write({ kind: "fact", body: "x", project: "ghost", area: "" }, here).memory.area).toBe("");
    expect(vault.saves[0]).toEqual({ ids: [a.id], op: "write" });
  });

  test("status default keys + key slugify", () => {
    expect(core.write({ kind: "status", body: "s1" }, here).memory.key).toBe("status-perps");
    expect(core.write({ kind: "status", body: "s2" }, { project: "ghost", area: "" }).memory.key).toBe("status");
    expect(core.write({ kind: "fact", body: "k", key: "  Auth Flow v2 " }, here).memory.key).toBe("auth-flow-v2");
    expect(core.write({ kind: "fact", body: "k", key: "Wave U/phoenix!" }, here).memory.key).toBe("wave-u-phoenix");
  });

  test("supersede by key within project: all active same-key rows superseded, new points at newest", () => {
    const a = core.write({ kind: "status", body: "v1" }, here);
    const b = core.write({ kind: "status", body: "v2" }, here);
    expect(b.superseded).toBe(a.id);
    expect(vault.saves.at(-1)).toEqual({ ids: [a.id, b.id], op: "supersede" });
    expect(vault.read(a.id)!.status).toBe("superseded");
    const other = core.write({ kind: "status", body: "other project" }, { project: "beta", area: "perps" });
    expect(other.superseded).toBeNull(); // key is per project
    // legacy: if several active rows share a key (hand edits), all are superseded
    vault.handEdit(mem({ id: "m900", project: "ghost", area: "perps", kind: "status", key: "status-perps", body: "hand", created: "2030-01-01T00:00:00Z" }));
    core.reindex({ project: "*" });
    expect(vault.commits).toEqual(["hifz: edit m900"]);
    const c = core.write({ kind: "status", body: "v3" }, here);
    expect(c.superseded).toBe("m900");
    expect(vault.read(b.id)!.status).toBe("superseded");
    expect(core.listMemories({ project: "ghost" }).map((m) => m.body)).toEqual(["v3"]);
  });

  test("getMemory returns the chain root → newest from any member", () => {
    const a = core.write({ kind: "fact", key: "k", body: "v1" }, here).id;
    const b = core.write({ kind: "fact", key: "k", body: "v2" }, here).id;
    const c = core.write({ kind: "fact", key: "k", body: "v3" }, here).id;
    for (const id of [a, b, c]) expect(core.getMemory(id)!.chain.map((r) => r.id)).toEqual([a, b, c]);
    expect(core.getMemory(b)!.chain.map((r) => r.status)).toEqual(["superseded", "superseded", "active"]);
    expect(core.getMemory(b)!).toMatchObject({ id: b, body: "v2", status: "superseded" });
    const solo = core.write({ kind: "fact", body: "alone" }, here).id;
    expect(core.getMemory(solo)!.chain.map((r) => r.id)).toEqual([solo]);
    expect(core.getMemory("mnope")).toBeNull();
  });
});

describe("close / edit / list / brief / graph", () => {
  test("close", () => {
    const t = core.write({ kind: "todo", body: "ship it" }, here).id;
    expect(core.close(t, "done").status).toBe("done");
    expect(vault.saves.at(-1)).toEqual({ ids: [t], op: "close" });
    expect(core.listMemories({ kind: "todo" })).toEqual([]);
    expect(core.listMemories({ status: "done" }).map((m) => m.id)).toEqual([t]);
    expect(core.close(t, "active").status).toBe("active");
    expect(err(() => core.close(t, "gone" as any)).code).toBe("bad_input");
    expect(err(() => core.close("mzzz", "done")).code).toBe("not_found");
  });

  test("edit in place, no supersede; secrets refused", async () => {
    const m = core.write({ kind: "fact", body: "old text" }, here).memory;
    const e = core.edit(m.id, { body: "new text", tags: ["a"], links: ["m1", "file:docs/x.md"], area: "web" });
    expect(e).toMatchObject({ id: m.id, body: "new text", tags: ["a"], links: ["m1", "file:docs/x.md"], area: "web", status: "active", created: m.created });
    expect(vault.saves.at(-1)).toEqual({ ids: [m.id], op: "edit" });
    expect((await core.search("new text"))[0].id).toBe(m.id);
    expect(await core.search("old")).toEqual([]);
    expect(err(() => core.edit(m.id, { body: "sk-abcdefghijklmnopqrstuvwxyz" })).code).toBe("secret");
    expect(err(() => core.edit(m.id, { body: " " })).code).toBe("bad_input");
    expect(err(() => core.edit("mzzz", { body: "x" })).code).toBe("not_found");
  });

  test("listMemories filters + limit", () => {
    for (let i = 0; i < 5; i++) core.write({ kind: "fact", body: `f${i}`, project: "a" });
    core.write({ kind: "todo", body: "t", project: "a" });
    core.write({ kind: "fact", body: "b", project: "b" });
    expect(core.listMemories({ project: "a", kind: "fact" }).length).toBe(5);
    expect(core.listMemories({ project: "a", limit: 2 }).length).toBe(2);
    expect(core.listMemories().length).toBe(7);
  });

  test("brief: prefs, area-scoped status/decisions/todos", () => {
    core.write({ kind: "preference", body: "terse replies" });
    core.write({ kind: "status", body: "perps wave U in progress" }, here);
    core.write({ kind: "status", body: "wallet stable" }, { project: "ghost", area: "wallet" });
    core.write({ kind: "status", body: "project wide status" }, { project: "ghost", area: "" });
    core.write({ kind: "decision", body: "phoenix over imperial" }, here);
    const t = core.write({ kind: "todo", body: "write the spec" }, here).id;
    const b = core.brief(here);
    expect(b.split("\n")[0]).toBe("HIFZ ghost/perps — search before reading md: hifz_search; log via hifz_write.");
    expect(b).toContain("prefs: terse replies");
    expect(b).toContain("status:\n- [perps] ");
    expect(b).toContain("perps wave U in progress");
    expect(b).toContain("project wide status");
    expect(b).not.toContain("wallet stable");
    expect(b).toContain(`todo:\n- ${t} write the spec`);
    expect(b.indexOf("[perps]")).toBeLessThan(b.indexOf("project wide status")); // own area first
    expect(core.brief({ project: "ghost", area: "" })).toContain("wallet stable");
    expect(core.brief({ project: "", area: "" })).toBe("HIFZ (no project) — search before reading md: hifz_search; log via hifz_write.\nprefs: terse replies");
  });

  test("brief: lessons from this project and global, not other projects", () => {
    const own = core.write({ kind: "feedback", body: "run bun test before claiming done", tags: ["lesson"], project: "ghost" }, here).id;
    core.write({ kind: "feedback", body: "never force push main", tags: "lesson", project: "*" });
    core.write({ kind: "feedback", body: "other project lesson", tags: ["lesson"], project: "other" });
    core.write({ kind: "feedback", body: "untagged feedback stays out", project: "ghost" }, here);
    const b = core.brief(here);
    expect(b).toContain(`lessons (mistakes not to repeat):\n- ${own} run bun test`);
    expect(b).toContain("never force push main");
    expect(b).not.toContain("other project lesson");
    expect(b).not.toContain("untagged feedback stays out");
    expect(b).not.toMatch(/prefs:.*never force push/); // lessons are not repeated in prefs
  });

  test("graph: links, supersedes, same-key", () => {
    const a = core.write({ kind: "decision", key: "perps", body: "v1" }, here).id;
    const b = core.write({ kind: "decision", key: "perps", body: "v2", links: [a, "file:docs/adr.md", "commit:99c19a2abcdef", "url:https://x", "session:claude:abc"] }, here).id;
    // hand-made duplicate key without supersedes link
    vault.handEdit(mem({ id: "m77", project: "ghost", kind: "decision", key: "perps", body: "dup", created: "2031-01-01T00:00:00Z", status: "active" }));
    core.reindex({ project: "*" });
    core.write({ kind: "fact", body: "elsewhere" }, { project: "beta", area: "" });
    const g = core.graph("ghost");
    expect(g.nodes.map((n) => n.id).sort()).toEqual([a, b, "commit:99c19a2abcdef", "file:docs/adr.md", "m77", "session:claude:abc"].sort());
    expect(g.nodes.find((n) => n.id === "commit:99c19a2abcdef")).toMatchObject({ type: "commit", label: "99c19a2", project: "ghost" });
    expect(g.nodes.find((n) => n.id === a)).toMatchObject({ type: "memory", label: "decision:perps", kind: "decision" });
    expect(g.edges).toContainEqual({ from: b, to: a, type: "supersedes" });
    expect(g.edges).toContainEqual({ from: b, to: a, type: "link" });
    expect(g.edges).toContainEqual({ from: b, to: "file:docs/adr.md", type: "link" });
    expect(g.edges).toContainEqual({ from: "m77", to: b, type: "same-key" });
    expect(g.edges.some((e) => e.type === "same-key" && e.to === a)).toBe(false);
    expect(core.graph().nodes.length).toBe(g.nodes.length + 1);
  });
});

describe("vault sync", () => {
  test("startup mirrors vault.all(); hand edits committed and re-mirrored on reindex; full rebuild", async () => {
    const v = new FakeVault(join(home, "vault2"));
    v.files.set("m5", mem({ id: "m5", project: "ghost", body: "albatross memory" }));
    v.files.set("m6", mem({ id: "m6", project: "ghost", body: "albatross old", status: "superseded" }));
    const { core: c } = makeCore(tmp("hifz-core-"), {}, v);
    expect((await c.search("albatross")).map((h) => h.id)).toEqual(["m5"]);
    v.handEdit(mem({ id: "m5", project: "ghost", body: "petrel memory" }));
    v.files.delete("m6");
    const r = c.reindex();
    expect(v.commits).toEqual(["hifz: edit m5"]);
    expect(r.memories).toBe(1);
    expect(await c.search("albatross")).toEqual([]);
    expect((await c.search("petrel"))[0].id).toBe("m5");
    expect(c.getMemory("m6")).toBeNull();
    expect(c.reindex({ full: true }).memories).toBe(1);
    expect(c.projects()).toEqual([]);
    expect(c.inbox.list()).toEqual([]);
    c.shutdown();
  });
});
