import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { etime, extraBinDirs, findBin, listProcesses, normalizeCmdline, parseWinProcs, processCwds, runCapture, runnable } from "../src/platform.ts";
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

test.skipIf(process.platform === "win32")("runCapture: keeps output on non-zero exit, never rejects, times out even when a grandchild holds stdout", async () => {
  expect(await runCapture(["sh", "-c", "echo out; echo err >&2; exit 1"])).toEqual({ stdout: "out\n", stderr: "err\n" });
  expect(await runCapture(["/nope/missing"])).toEqual({ stdout: "", stderr: "" });
  const t = Date.now();
  expect((await runCapture(["sh", "-c", "echo hi; sleep 5 & wait"], { timeoutMs: 200 })).stdout).toBe("");
  expect(Date.now() - t).toBeLessThan(2000);
});

// macOS only: rss misses compressed pages (it stayed flat while the daemon leaked 12 GB), so this needs the physical footprint
test.skipIf(process.platform !== "darwin")("runCapture does not retain captured output", async () => {
  const footprintMB = () => {
    const m = /phys_footprint:\s*([\d.]+)\s*(KB|MB|GB)/.exec(Bun.spawnSync(["footprint", "-p", String(process.pid)]).stdout.toString());
    if (!m) throw new Error("no footprint output");
    return +m[1]! * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2] as "KB" | "MB" | "GB"];
  };
  const dir = mkdtempSync(join(tmpdir(), "hifz-capture-"));
  try {
    const f = join(dir, "out.txt");
    writeFileSync(f, Array.from({ length: 4000 }, (_, i) => `${i} some process line with arguments ${i * 7919}`).join("\n"));
    const size = Bun.file(f).size;
    for (let i = 0; i < 50; i++) expect((await runCapture(["cat", f])).stdout.length).toBe(size);
    Bun.gc(true);
    const before = footprintMB();
    for (let i = 0; i < 600; i++) await runCapture(["cat", f]); // Bun 1.2.7 Response(Bun.spawn().stdout) retains nearly all of it
    Bun.gc(true);
    expect(footprintMB() - before).toBeLessThan(size * 600 / (1 << 20) / 2);
  } finally { rmQuiet(dir); }
}, 60_000);
