import { expect, test } from "bun:test";
import { extractJson, parseCitations, renderMessages, thinkFilter } from "../src/prompt.ts";
import { runTool, TOOL_DEFS } from "../src/tools.ts";
import { fakeCore, mem } from "./fakes.ts";

test("parseCitations handles single, grouped and repeated ids", () => {
  expect(parseCitations("uses magic links [m12], see [c34] and [m12, c5; m1a]. not [x9] or [m]")).toEqual(["m12", "c34", "c5", "m1a"]);
  expect(parseCitations("not in memory")).toEqual([]);
});

test("extractJson strips fences, prose and think blocks", () => {
  expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  expect(extractJson('<think>hmm {no}</think>Here you go: {"candidates":[]} done')).toEqual({ candidates: [] });
  expect(extractJson("[1,2]")).toEqual([1, 2]);
  expect(() => extractJson("nothing here")).toThrow();
});

test("thinkFilter drops think spans across chunk boundaries", () => {
  const f = thinkFilter();
  const out = ["Hi <th", "ink>secret", " stuff</thi", "nk> there", " [m1]"].map((c) => f(c)).join("") + f("", true);
  expect(out).toBe("Hi  there [m1]");
});

test("renderMessages flattens multi-turn chats", () => {
  const r = renderMessages([{ role: "system", content: "S" }, { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }]);
  expect(r.system).toBe("S");
  expect(r.prompt).toBe("USER:\na\n\nASSISTANT:\nb\n\nUSER:\nc");
  expect(renderMessages([{ role: "user", content: "only" }]).prompt).toBe("only");
});

test("tools run against the core with terse output", async () => {
  const core = fakeCore([mem("m1", "Use Bun for the daemon because of startup time.", { key: "runtime" }), mem("m2", "Deploy is manual", { kind: "todo" })]);
  expect(TOOL_DEFS.map((t) => t.function.name)).toEqual(["search", "get", "list", "brief"]);
  expect(await runTool("search", { q: "bun" }, core)).toContain("[m1] decision runtime (ghost-ai, 2026-10-01): Use Bun");
  expect(await runTool("get", { id: "[m2]" }, core)).toContain("Deploy is manual");
  expect(await runTool("get", { id: "c7", around: 1 }, core)).toContain("run deploy.sh");
  expect(await runTool("get", { id: "zz" }, core)).toContain("ids look like");
  expect(await runTool("list", { kind: "todo" }, core)).toBe("[m2] todo (ghost-ai, 2026-10-01): Deploy is manual");
  expect(await runTool("brief", {}, core, "ghost-ai")).toBe("brief for ghost-ai");
  expect(await runTool("nope", {}, core)).toContain("unknown tool");
});
