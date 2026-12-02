// OS differences in one place: binary lookup, spawning, process listing. macOS, Linux and native Windows.
import { execFile } from "child_process";
import { existsSync, readlinkSync, statSync } from "fs";
import { homedir } from "os";
import { delimiter, isAbsolute, join } from "path";
import type { ProcInfo } from "./types.ts";

export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";

export const homeDir = (): string => homedir();

/** looks like a path rather than a bare command name */
export const isPathLike = (s: string) => isAbsolute(s) || /[\\/]/.test(s);

/** Where agent CLIs usually land, beyond PATH (GUI-launched daemons often get a thin PATH). */
export function extraBinDirs(home = homeDir(), env: Record<string, string | undefined> = process.env, platform = process.platform): string[] {
  const common = [join(home, ".local", "bin"), join(home, ".bun", "bin")];
  if (platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return [...common, join(appData, "npm"), join(local, "Programs"), join(local, "hifz", "bin"), join(home, "scoop", "shims"),
      join(local, "Microsoft", "WinGet", "Links")];
  }
  const sys = platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : ["/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/snap/bin"];
  return [...common, ...sys, join(home, ".npm-global", "bin"), join(home, ".hifz", "bin")];
}

/** PATH (env) + extra dirs, as a list */
export function searchDirs(env: Record<string, string | undefined> = process.env, home = homeDir()): string[] {
  const path = env.PATH ?? env.Path ?? "";
  return [...new Set([...path.split(delimiter), ...extraBinDirs(home, env)].filter(Boolean))];
}

/** joins dirs back into a PATH value for this OS */
export const joinPath = (dirs: string[]) => dirs.filter(Boolean).join(delimiter);

const winExts = (env: Record<string, string | undefined>) => (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };

/** First existing binary among names, searched in dirs. Handles absolute paths and Windows extensions (.exe, .cmd, ...). */
export function findBin(names: string[], dirs: string[], o: { win?: boolean; env?: Record<string, string | undefined> } = {}): string | undefined {
  const win = o.win ?? IS_WIN, pathExt = winExts(o.env ?? process.env);
  for (const n of names) {
    // Windows: npm also writes an extensionless sh shim next to foo.cmd, which CreateProcess can't run, so only
    // names that already carry an extension are tried as-is
    const exts = !win ? [""] : /\.\w+$/.test(n) ? ["", ...pathExt] : pathExt;
    if (isPathLike(n)) {
      for (const e of exts) if (isFile(n + e)) return n + e;
      continue;
    }
    for (const d of dirs) for (const e of exts) { const p = join(d, n + e); if (isFile(p)) return p; }
  }
  return undefined;
}

/**
 * argv that actually runs on this OS. Windows can't CreateProcess a .cmd/.bat shim (npm installs every CLI as one),
 * so those go through cmd.exe; bare names are resolved first so the extension is known.
 */
export function runnable(argv: string[], o: { win?: boolean; dirs?: string[] } = {}): string[] {
  const win = o.win ?? IS_WIN;
  if (!win || !argv.length) return argv;
  const [cmd, ...rest] = argv;
  const bin = isPathLike(cmd!) && /\.\w+$/.test(cmd!) ? cmd! : findBin([cmd!], o.dirs ?? searchDirs(), { win }) ?? cmd!;
  return /\.(cmd|bat)$/i.test(bin) ? ["cmd.exe", "/d", "/s", "/c", bin, ...rest] : [bin, ...rest];
}

/**
 * Command line in a form the agent matchers understand on every OS: forward slashes, no quotes,
 * and no .exe/.cmd/.ps1/.js/.mjs suffix on path segments (`C:\npm\codex.cmd` and `node .../codex/bin/codex.js` → `.../codex`).
 */
export function normalizeCmdline(args: string): string {
  return args.replace(/\\/g, "/").replace(/"/g, "").replace(/\.(exe|cmd|bat|ps1|m?js)(?=\s|$)/gi, "");
}

/** ps-style elapsed time, [[dd-]hh:]mm:ss */
export function etime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000)), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d ? d + "-" : ""}${d || h ? p(h) + ":" : ""}${p(m)}:${p(s % 60)}`;
}

type Run = (argv: string[]) => Promise<string>;
// a cold PowerShell + CIM query can take 10 s+ on a busy Windows box
const RUN_TIMEOUT = IS_WIN ? 30_000 : 8000;
/**
 * Run a short command, capture its output; never rejects (spawn failure or timeout = empty output).
 * Uses child_process rather than `new Response(Bun.spawn(...).stdout).text()`: on Bun 1.2.7 the latter never frees the
 * captured output (native memory, invisible to GC and to rss once compressed), and a `ps` every 3 s grew to 12 GB in 5 days.
 */
export function runCapture(argv: string[], o: { timeoutMs?: number; env?: Record<string, string | undefined> } = {}): Promise<{ stdout: string; stderr: string }> {
  const none = { stdout: "", stderr: "" };
  return new Promise((resolve) => {
    let p: ReturnType<typeof execFile> | undefined;
    // a grandchild can hold stdout open past a kill, so the timeout settles on its own instead of waiting for close
    const timer = setTimeout(() => {
      resolve(none);
      try { p?.kill("SIGKILL"); } catch {}
      p?.stdout?.destroy();
      p?.stderr?.destroy();
    }, o.timeoutMs ?? RUN_TIMEOUT);
    try {
      p = execFile(argv[0]!, argv.slice(1), { encoding: "utf8", maxBuffer: 64 << 20, windowsHide: true, ...(o.env ? { env: o.env as NodeJS.ProcessEnv } : {}) },
        (_err, stdout, stderr) => { clearTimeout(timer); resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }); }); // non-zero exit still has output (lsof)
      p.stdin?.end();
    } catch { clearTimeout(timer); resolve(none); }
  });
}
const run: Run = async (argv) => (await runCapture(argv)).stdout;

export function parsePsOutput(out: string): ProcInfo[] {
  const procs: ProcInfo[] = [];
  for (const l of out.split("\n")) {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (m) procs.push({ pid: +m[1]!, ppid: +m[2]!, cpu: +m[3]!, rss: +m[4]!, etime: m[5]!, args: m[6]! });
  }
  return procs;
}

// Win32_Process via CIM; one JSON array. CPU% isn't cheap to get there, so it's 0.
export const WIN_PS_SCRIPT =
  "$ErrorActionPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
  "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p=$_.ProcessId; pp=$_.ParentProcessId; ws=$_.WorkingSetSize; " +
  "t=if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{''}; c=if($_.CommandLine){$_.CommandLine}else{$_.Name} } } | ConvertTo-Json -Compress";

export function parseWinProcs(json: string, now = Date.now()): ProcInfo[] {
  let rows: any;
  try { rows = JSON.parse(json.trim() || "[]"); } catch { return []; }
  if (!Array.isArray(rows)) rows = [rows];
  return rows.filter((r: any) => r && Number.isFinite(+r.p)).map((r: any): ProcInfo => {
    const start = r.t ? Date.parse(r.t) : NaN;
    return { pid: +r.p, ppid: +r.pp || 0, cpu: 0, rss: Math.round((+r.ws || 0) / 1024), etime: isNaN(start) ? "00:00" : etime(now - start),
      args: normalizeCmdline(String(r.c ?? "")) };
  });
}

/** Every process on the machine (async: never blocks the daemon's event loop). */
export async function listProcesses(o: { platform?: NodeJS.Platform; run?: Run } = {}): Promise<ProcInfo[]> {
  const platform = o.platform ?? process.platform, exec = o.run ?? run;
  if (platform === "win32") return parseWinProcs(await exec(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", WIN_PS_SCRIPT]));
  return parsePsOutput(await exec(["ps", "-axo", "pid=,ppid=,pcpu=,rss=,etime=,args="]));
}

export function parseLsofCwds(out: string): Map<number, string> {
  const cwd = new Map<number, string>();
  let cur = 0;
  for (const l of out.split("\n")) {
    if (l[0] === "p") cur = +l.slice(1);
    else if (l[0] === "n" && cur) cwd.set(cur, l.slice(1));
  }
  return cwd;
}

/** Working directory of each pid where the OS tells us: /proc on Linux, lsof on macOS. Windows has no cheap API; empty. */
export async function processCwds(pids: number[], o: { platform?: NodeJS.Platform; run?: Run } = {}): Promise<Map<number, string>> {
  const platform = o.platform ?? process.platform;
  if (!pids.length || platform === "win32") return new Map();
  if (platform === "linux" && existsSync("/proc/self/cwd")) {
    const m = new Map<number, string>();
    for (const pid of pids) { try { m.set(pid, readlinkSync(`/proc/${pid}/cwd`)); } catch {} }
    return m;
  }
  return parseLsofCwds(await (o.run ?? run)(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")]));
}
