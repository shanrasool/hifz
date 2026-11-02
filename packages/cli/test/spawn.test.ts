// Real auto-spawn: starts a detached `hifz daemon start` against a temp HIFZ_HOME, twice at once.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { HifzClient } from "@hifz/daemon";
import { autospawnEnabled, spawnDaemon } from "../src/spawn.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) {
    const info = HifzClient.readInfo(home);
    if (info?.pid) { try { process.kill(info.pid, "SIGTERM"); } catch {} }
    for (let i = 0; i < 50 && existsSync(join(home, "daemon.json")); i++) await Bun.sleep(100);
    rmQuiet(home);
  }
});

test("autospawnEnabled: on unless HIFZ_AUTOSPAWN is 0/false/no/off", () => {
  expect(autospawnEnabled({})).toBe(true);
  expect(autospawnEnabled({ HIFZ_AUTOSPAWN: "1" })).toBe(true);
  for (const v of ["0", "false", "NO", "off"]) expect(autospawnEnabled({ HIFZ_AUTOSPAWN: v })).toBe(false);
});

test("two agents starting at once get one daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "hifz-spawn-"));
  homes.push(home);
  const env = { HIFZ_HOME: home };
  const [a, b] = await Promise.all([spawnDaemon({ home, env, port: 0, waitMs: 15_000 }), spawnDaemon({ home, env, port: 0, waitMs: 15_000 })]);
  expect(a.client).not.toBeNull();
  expect(b.client).not.toBeNull();
  expect(a.client!.url).toBe(b.client!.url);
  expect((await a.client!.health()).ok).toBe(true);
  expect(existsSync(join(home, "daemon.spawn.lock"))).toBe(false);
}, 30_000);
