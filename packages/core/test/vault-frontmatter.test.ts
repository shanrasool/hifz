import { describe, expect, test } from "bun:test";
import { parseFrontmatter, parseValue, serializeFrontmatter, formatScalar } from "../src/vault/frontmatter.ts";
import { parseMemoryFile, serializeMemory } from "../src/vault/index.ts";
import type { Memory } from "../src/types.ts";

const DOC_EXAMPLE = `---
id: m195
project: ghost-ai-pc
area: perps
kind: decision
key: phoenix-perps-wave-u
status: active
tags: [perps, phoenix]
supersedes: m171
links: [m199, "file:ghost-ai/privacy-wallet/docs/adr/0015-phoenix-perps.md", "commit:99c19a2"]
source: {agent: claude, via: mcp, session: 32ae4502-61e3-435c-b3af-fc5c00d48514}
created: 2026-10-24T04:16:00Z
updated: 2026-10-24T04:16:00Z
---
Desktop perps move Imperial -> Phoenix (Wave U, spec first). Adopt privacy-wallet's Phoenix tooling too.
`;

const mem = (o: Partial<Memory> = {}): Memory => ({
  id: "m1", project: "p", area: "", kind: "fact", key: "", status: "active", tags: [], supersedes: null, links: [],
  source: {}, created: "2026-10-24T04:16:00Z", updated: "2026-10-24T04:16:00Z", body: "hello", ...o,
});

describe("frontmatter values", () => {
  test("scalars, quotes, nulls", () => {
    expect(parseValue("plain text")).toBe("plain text");
    expect(parseValue(`"a: b, [c]"`)).toBe("a: b, [c]");
    expect(parseValue(`'it''s'`)).toBe("it's");
    expect(parseValue(`"line\\nnext \\u00e9"`)).toBe("line\nnext é");
    expect(parseValue("null")).toBeNull();
    expect(parseValue("~")).toBeNull();
    expect(parseValue("")).toBeNull();
    expect(parseValue("value # comment")).toBe("value");
    expect(parseValue(`"x # not comment" # comment`)).toBe("x # not comment");
  });
  test("flow lists and maps", () => {
    expect(parseValue("[a, b ,  c]")).toEqual(["a", "b", "c"]);
    expect(parseValue("[]")).toEqual([]);
    expect(parseValue("[ a, ]")).toEqual(["a"]);
    expect(parseValue(`["x, y", 'z']`)).toEqual(["x, y", "z"]);
    expect(parseValue("{a: 1, b: \"two, three\", c: }")).toEqual({ a: "1", b: "two, three", c: null });
    expect(parseValue("{}")).toEqual({});
    expect(parseValue("{url: url:https://x.y/z}")).toEqual({ url: "url:https://x.y/z" });
  });
  test("malformed values throw", () => {
    expect(() => parseValue("[a, b")).toThrow();
    expect(() => parseValue(`"open`)).toThrow();
    expect(() => parseValue("{a 1}")).toThrow();
  });
  test("formatScalar quotes only when needed", () => {
    expect(formatScalar("abc")).toBe("abc");
    expect(formatScalar("2026-10-24T04:16:00Z")).toBe("2026-10-24T04:16:00Z");
    expect(formatScalar("commit:99c19a2")).toBe("commit:99c19a2");
    expect(formatScalar("*")).toBe('"*"');
    expect(formatScalar("")).toBe('""');
    expect(formatScalar("null")).toBe('"null"');
    expect(formatScalar("a, b")).toBe('"a, b"');
    expect(formatScalar("key: v")).toBe('"key: v"');
    expect(formatScalar(null)).toBe("null");
  });
});

describe("frontmatter documents", () => {
  test("docs/vault.md example parses", () => {
    const m = parseMemoryFile(DOC_EXAMPLE);
    expect(m).toMatchObject({
      id: "m195", project: "ghost-ai-pc", area: "perps", kind: "decision", key: "phoenix-perps-wave-u", status: "active",
      tags: ["perps", "phoenix"], supersedes: "m171",
      links: ["m199", "file:ghost-ai/privacy-wallet/docs/adr/0015-phoenix-perps.md", "commit:99c19a2"],
      source: { agent: "claude", via: "mcp", session: "32ae4502-61e3-435c-b3af-fc5c00d48514" },
      created: "2026-10-24T04:16:00Z", updated: "2026-10-24T04:16:00Z",
    });
    expect(m.body).toBe("Desktop perps move Imperial -> Phoenix (Wave U, spec first). Adopt privacy-wallet's Phoenix tooling too.");
  });

  test("memory round-trips exactly", () => {
    const cases = [
      mem(),
      mem({ id: "m7k2qd9x", project: "*", kind: "preference", key: "terse", tags: ["a b", "c,d", "null", ""].filter(Boolean),
        links: ["m1", "file:x/y z.md", "url:https://e.com/?a=1&b=2#h"], source: { agent: "claude", via: "mcp", session: "s:1" },
        supersedes: "m3", status: "superseded", body: "multi\n\nline body with --- inside\n---\nand yaml-ish: lines" }),
      mem({ area: "a: tricky", key: "'quoted'", body: '"starts with quote" and #hash' }),
    ];
    for (const m of cases) {
      const text = serializeMemory(m);
      expect(parseMemoryFile(text)).toEqual(m);
      expect(serializeMemory(parseMemoryFile(text))).toBe(text);
    }
  });

  test("serialized form is stable and readable", () => {
    expect(serializeMemory(mem({ project: "*", tags: ["x", "y"], source: { agent: "cli" } }))).toBe(`---
id: m1
project: "*"
area: ""
kind: fact
key: ""
status: active
tags: [x, y]
supersedes: null
links: []
source: {agent: cli}
created: 2026-10-24T04:16:00Z
updated: 2026-10-24T04:16:00Z
---
hello
`);
  });

  test("hand-edit tolerance", () => {
    const text = `\uFEFF---\r
# a comment line\r
id:   m42   \r
kind: "Decision"\r
tags:\r
  - one\r
  - "two, three"\r
-  four\r
links:   [ m1 ,m2 ]   # trailing comment\r
source:\r
  agent: codex\r
  via: 'cli'\r
\r
created: 2026-01-02 03:04:05\r
---\r
\r
Body here.\r
\r
`;
    const m = parseMemoryFile(text, { project: "proj", mtime: "2026-05-05T00:00:00Z" });
    expect(m).toEqual({
      id: "m42", project: "proj", area: "", kind: "decision", key: "", status: "active", tags: ["one", "two, three", "four"],
      supersedes: null, links: ["m1", "m2"], source: { agent: "codex", via: "cli" },
      created: "2026-01-02T03:04:05Z", updated: "2026-01-02T03:04:05Z", body: "Body here.",
    });
  });

  test("missing optional fields default; id/project from hints; comma tags; numeric supersedes", () => {
    const m = parseMemoryFile("---\nkind: todo\ntags: a, b ,c\nsupersedes: 12\n---\nx", { id: "m9", project: "*", mtime: "2026-02-02T00:00:00Z" });
    expect(m).toMatchObject({ id: "m9", project: "*", status: "active", tags: ["a", "b", "c"], supersedes: "m12", links: [], source: {}, created: "2026-02-02T00:00:00Z" });
  });

  test("rejects invalid memory files", () => {
    expect(() => parseMemoryFile("---\nid: m1\nproject: p\nkind: nope\n---\nx")).toThrow();
    expect(() => parseMemoryFile("---\nid: M1\nproject: p\nkind: fact\n---\nx")).toThrow();
    expect(() => parseMemoryFile("---\nid: m1\nproject: ../x\nkind: fact\n---\nx")).toThrow();
    expect(() => parseMemoryFile("---\nid: m1\nproject: p\nkind: fact\nstatus: gone\n---\nx")).toThrow();
    expect(() => parseMemoryFile("---\nid: m1\n  bad indent\n---\nx")).toThrow();
  });

  test("raw split: no frontmatter, empty frontmatter, dashes in values", () => {
    expect(parseFrontmatter("just text\n")).toEqual({ data: {}, body: "just text" });
    expect(parseFrontmatter("---\n---\nbody")).toEqual({ data: {}, body: "body" });
    expect(parseFrontmatter("---\nk: a---b\n---\nbody").data).toEqual({ k: "a---b" });
    expect(serializeFrontmatter({ a: "1", skip: undefined, l: ["x"] }, "")).toBe("---\na: 1\nl: [x]\n---\n");
  });
});
