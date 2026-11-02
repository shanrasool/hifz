// Start a detached `hifz daemon start` and wait until it answers. Used by `hifz daemon start --detach` and by
// auto-spawn (MCP, CLI and hooks start the daemon on first use instead of needing an OS service).
import { spawn } from "child_process";
import { closeSync, mkdirSync, openSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { HifzClient } from "@hifz/daemon";
import { selfArgv } from "./factories.ts";

export interface SpawnResult { client: HifzClient | null; pid?: number; log: string }

// HIFZ_AUTOSPAWN=0 turns auto-spawn off (e.g. when the daemon is managed by launchd/systemd or in tests)
export const autospawnEnabled = (env: Record<string, string | undefined>) => !/^(0|false|no|off)$/i.test(env.HIFZ_AUTOSPAWN ?? "");

const LOCK_STALE_MS = 20_000;

// one starter at a time: several agents opening at once must not race to start several daemons
function takeLock(file: string): boolean {
  try { writeFileSync(file, String(process.pid), { flag: "wx" }); return true; } catch {}
  try {
    if (Date.now() - statSync(file).mtimeMs < LOCK_STALE_MS) return false;
    unlinkSync(file);
    writeFileSync(file, String(process.pid), { flag: "wx" });
    return true;
  } catch { return false; }
}

async function waitUp(home: string, ms: number, gone: () => boolean = () => false): Promise<HifzClient | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const c = await HifzClient.connect(home, 500);
    if (c) return c;
    if (gone()) break;
    await Bun.sleep(100);
  }
  return HifzClient.connect(home, 500); // it may have lost a start race to a daemon that is now up
}

export async function spawnDaemon(o: { home: string; env: Record<string, string | undefined>; port?: number; waitMs?: number }): Promise<SpawnResult> {
  mkdirSync(o.home, { recursive: true });
  const log = join(o.home, "daemon.log"), lock = join(o.home, "daemon.spawn.lock"), wait = o.waitMs ?? 10_000;
  if (!takeLock(lock)) return { client: await waitUp(o.home, wait), log }; // another process is starting it
  try {
    const fd = openSync(log, "a");
    const [cmd, ...pre] = selfArgv();
    let exited = false;
    const child = spawn(cmd!, [...pre, "daemon", "start", ...(o.port != null ? ["--port", String(o.port)] : [])], {
      detached: true, windowsHide: true, stdio: ["ignore", fd, fd],
      env: { ...process.env, ...o.env, HIFZ_HOME: o.home } as NodeJS.ProcessEnv,
    });
    child.once("exit", () => { exited = true; });
    child.once("error", () => { exited = true; });
    child.unref();
    closeSync(fd);
    return { client: await waitUp(o.home, wait, () => exited), pid: child.pid, log };
  } finally {
    try { unlinkSync(lock); } catch {}
  }
}
