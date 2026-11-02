import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { etime, extraBinDirs, findBin, listProcesses, normalizeCmdline, parseWinProcs, processCwds, runnable } from "../src/platform.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const dir = mkdtempSync(join(tmpdir(), "hifz-plat-"));
afterAll(() => rmQuiet(dir));
mkdirSync(join(dir, "a")); mkdirSync(join(dir, "b"));
writeFileSync(join(dir, "b", "claude"), ""); writeFileSync(join(dir, "b", "codex.cmd"), ""); writeFileSync(join(dir, "a", "codex"), ""); // npm's sh shim writeFileSync(join(dir, "a", "gemini.EXE"), "");

test("findBin: PATH order, absolute paths, Windows PATHEXT", () => {
  const dirs = [join(dir, "a"), join(dir, "b")];
  expect(findBin(["claude"], dirs, { win: false })).toBe(join(dir, "b", "claude"));
  expect(findBin(["codex"], dirs, { win: false })).toBe(join(dir, "a", "codex"));
  expect(findBin(["codex"], dirs, { win: true, env: { PATHEXT: ".EXE;.CMD" } })).toBe(join(dir, "b", "codex.cmd")); // not a/codex
  expect(findBin(["codex.cmd"], dirs, { win: true, env: { PATHEXT: ".EXE;.CMD" } })).toBe(join(dir, "b", "codex.cmd"));
  expect(findBin(["nope", join(dir, "b", "claude")], dirs, { win: false })).toBe(join(dir, "b", "claude"));
  expect(findBin([join(dir, "b", "codex")], dirs, { win: true, env: { PATHEXT: ".CMD" } })).toBe(join(dir, "b", "codex.cmd"));
  expect(findBin(["a"], [dir], { win: false })).toBeUndefined(); // directories are not binaries
});

test("runnable: .cmd/.bat shims go through cmd.exe on Windows only", () => {
  const dirs = [join(dir, "a"), join(dir, "b")];
  expect(runnable(["codex", "--version"], { win: false, dirs })).toEqual(["codex", "--version"]);
  expect(runnable(["codex", "--version"], { win: true, dirs })).toEqual(["cmd.exe", "/d", "/s", "/c", join(dir, "b", "codex.cmd"), "--version"]);
  expect(runnable(["C:/x/claude.exe", "-p"], { win: true, dirs })).toEqual(["C:/x/claude.exe", "-p"]);
  expect(runnable(["unknown", "x"], { win: true, dirs })).toEqual(["unknown", "x"]);
});

test("normalizeCmdline", () => {
  expect(normalizeCmdline('"C:\\Program Files\\nodejs\\node.exe" C:\\npm\\codex\\bin\\codex.js exec')).toBe("C:/Program Files/nodejs/node C:/npm/codex/bin/codex exec");
  expect(normalizeCmdline("/opt/homebrew/bin/claude --resume")).toBe("/opt/homebrew/bin/claude --resume");
});

test("etime matches ps formats", () => {
  expect(etime(5_000)).toBe("00:05");
  expect(etime(3_725_000)).toBe("01:02:05");
  expect(etime(90_061_000)).toBe("1-01:01:01");
});

test("parseWinProcs: CIM JSON (array or single object)", () => {
  const now = Date.parse("2026-11-01T12:00:00Z");
  const rows = parseWinProcs(JSON.stringify([
    { p: 4, pp: 0, ws: 2048, t: "", c: "System" },
    { p: 100, pp: 4, ws: 10_485_760, t: "2026-11-01T11:00:00.0000000Z", c: "C:\\Users\\a\\.local\\bin\\claude.exe" },
  ]), now);
  expect(rows).toEqual([
    { pid: 4, ppid: 0, cpu: 0, rss: 2, etime: "00:00", args: "System" },
    { pid: 100, ppid: 4, cpu: 0, rss: 10240, etime: "01:00:00", args: "C:/Users/a/.local/bin/claude" },
  ]);
  expect(parseWinProcs('{"p":7,"pp":1,"ws":0,"t":"","c":"x"}', now).map((r) => r.pid)).toEqual([7]);
  expect(parseWinProcs("garbage")).toEqual([]);
});

test("extraBinDirs per OS", () => {
  expect(extraBinDirs("/h", {}, "darwin")).toContain("/opt/homebrew/bin");
  expect(extraBinDirs("/h", {}, "linux")).toContain("/usr/local/bin");
  expect(extraBinDirs("C:\\Users\\a", { APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32")).toContain(join("C:\\Users\\a\\AppData\\Roaming", "npm"));
});

test("listProcesses / processCwds on this machine", async () => {
  const me = (await listProcesses()).find((p) => p.pid === process.pid);
  expect(me?.ppid).toBe(process.ppid);
  const cwds = await processCwds([process.pid]);
  if (process.platform !== "win32") expect(cwds.get(process.pid)).toBeTruthy();
});
