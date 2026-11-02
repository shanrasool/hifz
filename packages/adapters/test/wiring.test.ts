// unit tests for the config-editing helpers and protobuf reader
import { expect, test } from "bun:test";
import { rulesBlock, RULES_TEXT } from "../src/rules.ts";
import { pbDecode, pbEncode, pbStr, pbAll } from "../src/protobuf.ts";
import { tomlHasTable, tomlReplaceTable, tomlTable } from "../src/wiring.ts";
import { hookCommand, memTool, writtenId } from "../src/util.ts";

const TOML = `model = "x"

[mcp_servers.hifz]
command = "old"

[mcp_servers.hifz.env]
A = "1"

[mcp_servers.other]
command = "keep"
args = [
  "a",
]
`;

test("toml: replace table + sub-tables in place, remove, append", () => {
  const t = tomlTable("mcp_servers.hifz", { command: "bun", args: ["a b", 'q"x'] });
  expect(t).toBe(`[mcp_servers.hifz]\ncommand = "bun"\nargs = ["a b", "q\\"x"]\n`);
  const r = tomlReplaceTable(TOML, "mcp_servers.hifz", t);
  expect(r).toBe(`model = "x"\n\n[mcp_servers.hifz]\ncommand = "bun"\nargs = ["a b", "q\\"x"]\n\n[mcp_servers.other]\ncommand = "keep"\nargs = [\n  "a",\n]\n`);
  const removed = tomlReplaceTable(TOML, "mcp_servers.hifz", null);
  expect(removed).toBe(`model = "x"\n\n[mcp_servers.other]\ncommand = "keep"\nargs = [\n  "a",\n]\n`);
  expect(tomlHasTable(removed, "mcp_servers.hifz")).toBe(false);
  expect(tomlHasTable(`[ "mcp_servers" . "hifz" ]\n`, "mcp_servers.hifz")).toBe(true);
  expect(tomlReplaceTable("", "mcp_servers.hifz", t)).toBe(t);
  expect(tomlHasTable(`[mcp_servers.hifzz]\n`, "mcp_servers.hifz")).toBe(false);
});

test("rules block is generic and uses hifz tool names", () => {
  expect(rulesBlock().startsWith("<!-- hifz-begin -->\n")).toBe(true);
  expect(rulesBlock().endsWith("\n<!-- hifz-end -->")).toBe(true);
  for (const t of ["hifz_brief", "hifz_search", "hifz_get", "hifz_write", "hifz_close"]) expect(RULES_TEXT).toContain(t);
  expect(RULES_TEXT).not.toMatch(/ghost|mem_|Documents\/work/);
});

test("mem tool classification across agents", () => {
  for (const n of ["mcp__hifz__hifz_search", "hifz_hifz_get", "hifz_brief", "mcp__mem__mem_search", "mem_mem_get", "hifz_ask"]) expect([n, memTool(n)]).toEqual([n, "read"]);
  for (const n of ["mcp__hifz__hifz_write", "mem_write", "hifz_hifz_write"]) expect([n, memTool(n)]).toEqual([n, "write"]);
  expect(memTool("mcp__hifz__agent_run")).toBe("other");
  for (const n of ["Bash", "read_file", "mcp__pencil__batch_design", "memory_search"]) expect([n, memTool(n)]).toEqual([n, null]);
  expect(writtenId("m7k2qd9x saved (superseded m12)")).toBe("m7k2qd9x");
  expect(writtenId("refused: looks like a secret")).toBe(null);
});

test("hook command derives from the MCP launcher", () => {
  // hooks run under sh on unix and cmd.exe/PowerShell on Windows: single quotes there would be literal
  const q = process.platform === "win32" ? '"' : "'";
  expect(hookCommand(["/usr/bin/bun", "/My Apps/hifz/cli.ts", "mcp"], "claude-start")).toBe(`/usr/bin/bun ${q}/My Apps/hifz/cli.ts${q} hook claude-start`);
  expect(hookCommand(["hifz", "mcp"], "claude-stop")).toBe("hifz hook claude-stop");
});

test("protobuf round trip", () => {
  const b = pbEncode([[1, 14], [19, [[2, "héllo"]]], [7, [[2, "a"]]], [7, [[2, "b"]]]]);
  const m = pbDecode(b);
  expect(pbStr(m, 19, 2)).toBe("héllo");
  expect(pbAll(m, 7).map((x) => pbStr(x, 2))).toEqual(["a", "b"]);
  expect(m!.get(1)).toEqual([14]);
  expect(pbDecode(new Uint8Array([0x0a, 0x05, 0x01]))).toBe(null); // truncated length-delimited field
});

test("eachLine streams complete lines across chunk boundaries and reports the resume offset", async () => {
  const { eachLine, jsonlFrom } = await import("../src/util.ts");
  const { mkdtempSync, writeFileSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const d = mkdtempSync(join(tmpdir(), "hifz-lines-")), f = join(d, "t.jsonl");
  const long = "x".repeat(50);
  writeFileSync(f, `{"a":1}\n\n${long}\n{"é":"ü"}\npartial`);
  const got: string[] = [];
  const next = eachLine(f, 0, (l) => got.push(l), 7); // tiny chunks: lines and a multi-byte char straddle reads
  expect(got).toEqual(['{"a":1}', long, '{"é":"ü"}']);
  expect(next).toBe(Buffer.byteLength(`{"a":1}\n\n${long}\n{"é":"ü"}\n`));
  expect(jsonlFrom(f, next)).toEqual({ lines: [], next });
  expect(jsonlFrom(f, 8).lines).toEqual([long, '{"é":"ü"}']);
  expect(eachLine(join(d, "missing"), 5, () => {})).toBe(5);
  rmSync(d, { recursive: true, force: true });
});
