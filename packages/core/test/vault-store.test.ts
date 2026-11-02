import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVault, commitMessage, projectFolder, serializeMemory } from "../src/vault/index.ts";
import type { Memory } from "../src/types.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "hifz-vault-")); dirs.push(d); return d; };
afterAll(() => dirs.forEach((d) => rmQuiet(d)));

const git = (root: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root }).stdout.toString().trim();
const mem = (o: Partial<Memory> = {}): Memory => ({
  id: "m1", project: "proj", area: "", kind: "decision", key: "k", status: "active", tags: [], supersedes: null, links: [],
  source: { agent: "cli", via: "cli" }, created: "2026-10-24T04:16:00Z", updated: "2026-10-24T04:16:00Z", body: "first", ...o,
});

describe("vault store", () => {
  test("empty vault reads nothing and does not create git until first save", () => {
    const v = createVault(join(tmp(), "vault"));
    expect(v.all()).toEqual([]);
    expect(v.read("m1")).toBeNull();
    expect(v.changedSinceCommit()).toEqual([]);
  });

  test("save writes files, inits git with .gitattributes, one commit per save", () => {
    const root = join(tmp(), "vault");
    const v = createVault(root);
    v.save([mem()], "write");
    expect(existsSync(join(root, ".git"))).toBe(true);
    expect(readFileSync(join(root, ".gitattributes"), "utf8")).toContain("eol=lf");
    expect(readFileSync(join(root, "proj/m1.md"), "utf8")).toBe(serializeMemory(mem()));
    expect(git(root, "log", "--format=%an <%ae>|%s")).toBe("hifz <hifz@localhost>|hifz: write m1 decision:k\nhifz <hifz@localhost>|hifz: init vault");

    const old = { ...mem(), status: "superseded" as const, updated: "2026-10-25T00:00:00Z" };
    const nu = mem({ id: v.newId(), supersedes: "m1", body: "second", created: "2026-10-25T00:00:00Z", updated: "2026-10-25T00:00:00Z" });
    v.save([old, nu], "supersede");
    expect(git(root, "log", "-1", "--format=%s")).toBe(`hifz: supersede ${nu.id} m1 decision:k`);
    expect(git(root, "rev-list", "--count", "HEAD")).toBe("3");
    expect(git(root, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual([`proj/${nu.id}.md`, "proj/m1.md"].sort());
    expect(v.read("m1")!.status).toBe("superseded");
    expect(v.read(nu.id)).toEqual(nu);
    expect(v.all().map((m) => m.id).sort()).toEqual([nu.id, "m1"].sort());

    v.save([mem({ id: "m5", project: "*", kind: "preference", key: "" })], "write", "custom message");
    expect(existsSync(join(root, "_global/m5.md"))).toBe(true);
    expect(v.read("m5")!.project).toBe("*");
    expect(git(root, "log", "-1", "--format=%s")).toBe("custom message");
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  test("saving identical content makes no empty commit", () => {
    const root = join(tmp(), "v");
    const v = createVault(root);
    v.save([mem()], "write");
    v.save([mem()], "edit");
    expect(git(root, "rev-list", "--count", "HEAD")).toBe("2");
  });

  test("moving a memory to another project removes the old file in the same commit", () => {
    const root = join(tmp(), "v");
    const v = createVault(root);
    v.save([mem()], "write");
    v.save([mem({ project: "other" })], "edit");
    expect(existsSync(join(root, "proj/m1.md"))).toBe(false);
    expect(v.read("m1")!.project).toBe("other");
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  test("rejects bad ids, projects, traversal", () => {
    const v = createVault(join(tmp(), "v"));
    for (const project of ["../x", "/abs", "a/b", "a\\b", "..", ".git", "_global", "", "x/../y"]) {
      expect(() => v.save([mem({ project })], "write")).toThrow();
      expect(() => projectFolder(project)).toThrow();
    }
    for (const id of ["../m1", "m1/../x", "M1", "m", "mABC", "m1234567890123", "x1"]) expect(() => v.save([mem({ id })], "write")).toThrow();
    expect(() => v.save([mem({ supersedes: "../m1" })], "write")).toThrow();
    expect(() => v.save([mem({ body: "  " })], "write")).toThrow();
    expect(v.read("../etc/passwd")).toBeNull();
    expect(projectFolder("*")).toBe("_global");
    expect(projectFolder("acme-app.pc_2")).toBe("acme-app.pc_2");
  });

  test("newId format and uniqueness", () => {
    const v = createVault(join(tmp(), "v"));
    const ids = new Set(Array.from({ length: 2000 }, () => v.newId()));
    expect(ids.size).toBe(2000);
    for (const id of ids) { expect(id).toMatch(/^m[0-9a-z]{7}$/); expect(id).not.toMatch(/^m\d+$/); }
  });

  test("changedSinceCommit + commitPending pick up hand edits, additions, deletions", () => {
    const root = join(tmp(), "v");
    const v = createVault(root);
    v.save([mem(), mem({ id: "m2" }), mem({ id: "m3" })], "write");
    expect(v.changedSinceCommit()).toEqual([]);
    writeFileSync(join(root, "proj/m1.md"), readFileSync(join(root, "proj/m1.md"), "utf8").replace("first", "edited by hand"));
    mkdirSync(join(root, "newproj"));
    writeFileSync(join(root, "newproj/m9.md"), "---\nkind: fact\n---\nhand added\n");
    rmSync(join(root, "proj/m2.md"));
    writeFileSync(join(root, "notes.txt"), "ignored");
    expect(v.changedSinceCommit().sort()).toEqual(["m1", "m2", "m9"]);
    expect(v.read("m1")!.body).toBe("edited by hand");
    expect(v.read("m9")).toMatchObject({ id: "m9", project: "newproj", kind: "fact", body: "hand added" });
    expect(v.read("m2")).toBeNull();
    v.commitPending("hifz: edit m1 m2 m9");
    expect(v.changedSinceCommit()).toEqual([]);
    expect(git(root, "log", "-1", "--format=%an|%s")).toBe("hifz|hifz: edit m1 m2 m9");
    v.commitPending("nothing"); // no-op
    expect(git(root, "log", "-1", "--format=%s")).toBe("hifz: edit m1 m2 m9");
  });

  test("all() skips unparseable files but they show as changed", () => {
    const root = join(tmp(), "v");
    const v = createVault(root);
    v.save([mem()], "write");
    writeFileSync(join(root, "proj/m7.md"), "---\nkind: [broken\n---\nx");
    writeFileSync(join(root, "proj/README.md"), "not a memory");
    expect(v.all().map((m) => m.id)).toEqual(["m1"]);
    expect(v.changedSinceCommit()).toEqual(["m7"]);
  });

  test("works inside an existing git repo with a user hook that would fail", () => {
    const root = join(tmp(), "v");
    mkdirSync(join(root, ".git/hooks"), { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    writeFileSync(join(root, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const v = createVault(root);
    v.save([mem()], "write");
    expect(git(root, "log", "-1", "--format=%s")).toBe("hifz: write m1 decision:k");
  });

  test("without git (HIFZ_VAULT_GIT=0) the vault is plain files", () => {
    const prev = process.env.HIFZ_VAULT_GIT;
    process.env.HIFZ_VAULT_GIT = "0";
    try {
      const root = join(tmp(), "vault");
      const v = createVault(root);
      v.save([mem()], "write");
      v.save([mem({ body: "second", project: "other" })], "write");
      expect(existsSync(join(root, ".git"))).toBe(false);
      expect(existsSync(join(root, "proj", "m1.md"))).toBe(false); // moved with its project
      expect(v.read("m1")?.body).toBe("second");
      expect(v.all().map((m) => m.project)).toEqual(["other"]);
      expect(v.changedSinceCommit()).toEqual([]);
      v.commitPending("noop"); // no-op without git
    } finally {
      if (prev === undefined) delete process.env.HIFZ_VAULT_GIT; else process.env.HIFZ_VAULT_GIT = prev;
    }
  });

  test("commitMessage formats", () => {
    expect(commitMessage("close", [mem({ status: "done", kind: "todo", key: "" })])).toBe("hifz: close m1 todo:-");
    expect(commitMessage("import", [mem(), mem({ id: "m2" }), mem({ id: "m3" }), mem({ id: "m4" })])).toBe("hifz: import 4 memories");
  });
});
