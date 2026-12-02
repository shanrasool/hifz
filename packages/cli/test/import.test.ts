import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { main, factories as realFactories, type Factories, type Io } from "../src/index.ts";
import { frontmatter, parseJsonMemories, splitRules } from "../src/importers.ts";
import { fakeAdapter, fakeBrains, fakeCore } from "../../daemon/test/fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

function env() {
  const home = mkdtempSync(join(tmpdir(), "hifz-import-"));
  cleanups.push(() => { try { rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} });
  const proj = join(home, "proj"), user = join(home, "user");
  mkdirSync(proj, { recursive: true });
  const core = fakeCore(home, proj);
  const f: Factories = { ...realFactories, openCore: () => core, adapters: () => [fakeAdapter()], brains: () => fakeBrains(), capture: () => undefined,
    scanProcesses: () => [], mcpCommand: () => ["hifz", "mcp"], spawnDaemon: async () => null };
  return { home, proj, user, core, f };
}
async function run(argv: string[], e: ReturnType<typeof env>, tty?: string[]) {
  let out = "";
  const io: Io = { out: (s) => { out += s; }, err: (s) => { out += s; }, stdin: async () => "", env: { HIFZ_HOME: e.home, HOME: e.user }, cwd: e.proj,
    factories: e.f, ...(tty ? { isTTY: true, ask: async () => tty.shift() ?? "" } : {}) };
  return { code: await main(argv, io), out };
}
const put = (file: string, text: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text); };

test("frontmatter: flat keys and one nested level", () => {
  const { meta, body } = frontmatter("---\nname: gotchas\ndescription: \"two footguns\"\nmetadata: \n  type: project\n---\n\nBody here\n");
  expect(meta).toEqual({ name: "gotchas", description: "two footguns", "metadata.type": "project" });
  expect(body.trim()).toBe("Body here");
  expect(frontmatter("no fm").body).toBe("no fm");
});

test("splitRules: one entry per top-level item or paragraph, headings kept, hifz/legacy blocks and comments dropped", () => {
  const r = splitRules(`# Style
- Use tabs in Go files, spaces elsewhere
  (continuation of the same rule)
- Never commit .env files

Paragraph rule: run the linter before pushing.

<!-- hifz-begin -->
- hifz instructions are ours, skip
<!-- hifz-end -->
<!-- mem-begin -->old block<!-- mem-end -->
<!-- caveman-begin -->
## Testing
1. Tests live next to the code they test
\`\`\`sh
# not a heading
bun test
\`\`\`
- ok
`);
  expect(r.map((x) => [x.heading, x.body.split("\n")[0]])).toEqual([
    ["Style", "- Use tabs in Go files, spaces elsewhere"],
    ["Style", "- Never commit .env files"],
    ["Style", "Paragraph rule: run the linter before pushing."],
    ["Testing", "1. Tests live next to the code they test"],
  ]);
  expect(r[0]!.body).toContain("continuation");
  expect(r[3]!.body).toContain("bun test"); // code fence stays with its item
});

test("parseJsonMemories: mem0 results, plain lists, JSONL", () => {
  expect(parseJsonMemories(JSON.stringify({ results: [{ id: "1", memory: "Prefers dark mode", categories: ["ui"] }, { id: "2" }] })))
    .toEqual([{ body: "Prefers dark mode", tags: ["ui"] }]);
  expect(parseJsonMemories(JSON.stringify(["a fact", { text: "b", kind: "decision", project: "web" }])))
    .toEqual([{ body: "a fact", tags: [] }, { body: "b", kind: "decision", project: "web", tags: [] }]);
  expect(parseJsonMemories('{"content":"one"}\n{"content":"two"}\nnot json\n').map((r) => r.body)).toEqual(["one", "two"]);
});

test("import: lists sources, previews, writes on --yes or Enter, skips what is already there", async () => {
  const e = env();
  const mdir = join(e.user, ".claude", "projects", "-x-proj");
  put(join(mdir, "s1.jsonl"), JSON.stringify({ type: "user", cwd: e.proj }) + "\n");
  put(join(mdir, "memory", "MEMORY.md"), "- [Gotchas](gotchas.md)\n");
  put(join(mdir, "memory", "gotchas.md"), "---\nname: build-gotchas\ndescription: build is not idempotent\nmetadata:\n  type: project\n---\nSize from target, not remaining.\n");
  put(join(mdir, "memory", "terse.md"), "---\nname: terse\ntype: feedback\n---\nKeep answers short.\n");
  put(join(e.user, ".claude", "CLAUDE.md"), "- Always use bun, never npm or yarn\n");

  const list = await run(["import"], e);
  expect(list.out).toContain("Claude Code auto-memory (2 files found)");
  expect(list.out).toContain("(1 global)");

  const dry = await run(["import", "claude"], e);
  expect(dry.out).toContain("claude: 2 new, 0 already in hifz");
  expect(dry.out).toContain("dry run");
  expect(e.core.mems.size).toBe(0);

  expect((await run(["import", "claude", "--yes"], e)).out).toContain("imported 2 memories");
  const ms = [...e.core.mems.values()];
  expect(ms.find((m) => m.key === "claude-build-gotchas")).toMatchObject({ kind: "fact", project: "demo", body: "build is not idempotent\n\nSize from target, not remaining." });
  expect(ms.find((m) => m.key === "claude-terse")).toMatchObject({ kind: "feedback", project: "*" });
  expect((await run(["import", "claude", "--yes"], e)).out).toContain("claude: 0 new, 2 already in hifz");

  expect((await run(["import", "rules"], e, ["n"])).out).toContain("dry run");
  expect((await run(["import", "rules"], e, [""])).out).toContain("imported 1 memories");
  expect([...e.core.mems.values()].find((m) => m.kind === "preference")).toMatchObject({ project: "*", body: "Always use bun, never npm or yarn" });

  put(join(e.proj, "mem0.json"), JSON.stringify({ results: [{ memory: "Deploys go out on Tuesdays" }] }));
  await run(["import", "json", "mem0.json", "--yes", "--project", "demo"], e);
  expect([...e.core.mems.values()].find((m) => m.body === "Deploys go out on Tuesdays")).toMatchObject({ kind: "fact", project: "demo" });
  expect((await run(["import", "nope"], e)).code).toBe(2);
});

test("import markdown: registers the folder as a project in config.toml and indexes it in place", async () => {
  const e = env();
  const vault = join(e.user, "My Vault");
  put(join(vault, "daily", "a.md"), "# a");
  put(join(vault, ".obsidian", "x.md"), "ignored");
  const dry = await run(["import", "markdown", vault], e);
  expect(dry.out).toContain("would add project my-vault");
  expect(dry.out).toContain("(1 notes");
  const r = await run(["import", "obsidian", vault, "--yes"], e);
  expect(r.out).toContain("added my-vault");
  const cfg = readFileSync(join(e.home, "config.toml"), "utf8");
  expect(cfg).toContain("[projects.my-vault]");
  expect(cfg).toContain(`path = ${JSON.stringify(vault)}`);
  expect(e.core.reindexed).toContainEqual({ project: "my-vault" });
  expect((await run(["import", "markdown", vault, "--yes"], e)).out).toContain("already in");
});
