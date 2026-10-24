import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateLegacy } from "../src/migrate/index.ts";
import { createVault } from "../src/vault/index.ts";

const root = mkdtempSync(join(tmpdir(), "hifz-migrate-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", ...a], { cwd }).stdout.toString().trim();

function fixture(path: string) {
  const db = new Database(path);
  db.exec(`CREATE TABLE memories(id INTEGER PRIMARY KEY, project TEXT, area TEXT, kind TEXT, key TEXT, body TEXT, tags TEXT,
    status TEXT DEFAULT 'active', supersedes INT, created TEXT, updated TEXT, source TEXT);`);
  const ins = db.prepare("INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
  ins.run(1, "*", "", "preference", "", "Terse answers.", "", "active", null, "2026-10-24T11:05:36Z", "2026-10-24T11:05:36Z", "cli");
  ins.run(2, "ghost-ai", "perps", "decision", "phoenix", "Use Imperial.", "perps, ,imperial ", "superseded", null, "2026-10-24 11:05:54", "2026-10-25 08:00:00", "seed");
  ins.run(3, "ghost-ai", "perps", "decision", "phoenix", "Use Phoenix.", "perps,phoenix", "active", 2, "2026-10-25T08:00:00.123Z", null, "mcp");
  ins.run(4, "proof-of-war", "", "todo", "", "Ship it.", null, "done", null, "2026-10-24T12:00:00+02:00", "2026-10-26T00:00:00Z", null);
  ins.run(5, "ghost-ai", "", "bogus", "", "bad kind", "", "active", null, "2026-10-24T11:05:36Z", null, "");
  ins.run(6, "../evil", "", "fact", "", "traversal", "", "active", null, "2026-10-24T11:05:36Z", null, "");
  ins.run(7, "ghost-ai", "", "fact", "", "leaked " + "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789", "", "active", null, null, null, "");
  db.close();
}

test("migrates legacy rows into one import commit, read-only, idempotent", () => {
  const dbPath = join(root, "mem.db");
  fixture(dbPath);
  const before = readFileSync(dbPath);
  const vroot = join(root, "vault");
  const vault = createVault(vroot);
  const r = migrateLegacy(dbPath, vault);
  expect(r.imported).toBe(4);
  expect(r.skipped).toBe(3);
  expect(r.byStatus).toEqual({ active: 2, superseded: 1, done: 1 });
  expect(r.errors.length).toBe(3);
  expect(r.errors.join("\n")).toMatch(/m5: unknown kind/);
  expect(r.errors.join("\n")).toMatch(/m6: project not slug-safe/);
  expect(r.errors.join("\n")).toMatch(/m7: refused, looks like a secret/);

  expect(vault.read("m1")).toEqual({
    id: "m1", project: "*", area: "", kind: "preference", key: "", status: "active", tags: [], supersedes: null, links: [],
    source: { agent: "cli", via: "import" }, created: "2026-10-24T11:05:36Z", updated: "2026-10-24T11:05:36Z", body: "Terse answers.",
  });
  expect(vault.read("m2")).toMatchObject({ status: "superseded", tags: ["perps", "imperial"], created: "2026-10-24T11:05:54Z", updated: "2026-10-25T08:00:00Z", source: { agent: "seed", via: "import" } });
  expect(vault.read("m3")).toMatchObject({ supersedes: "m2", created: "2026-10-25T08:00:00Z", updated: "2026-10-25T08:00:00Z", area: "perps", key: "phoenix" });
  expect(vault.read("m4")).toMatchObject({ project: "proof-of-war", status: "done", created: "2026-10-24T10:00:00Z", source: { agent: "import", via: "import" } });

  expect(git(vroot, "rev-list", "--count", "HEAD")).toBe("2"); // init + import
  expect(git(vroot, "log", "-1", "--format=%s")).toBe("hifz: import 4 memories from legacy mem");
  expect(git(vroot, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["_global/m1.md", "ghost-ai/m2.md", "ghost-ai/m3.md", "proof-of-war/m4.md"]);
  expect(readFileSync(dbPath).equals(before)).toBe(true);

  const again = migrateLegacy(dbPath, vault);
  expect(again).toMatchObject({ imported: 0, skipped: 7 });
  expect(git(vroot, "rev-list", "--count", "HEAD")).toBe("2");
});
