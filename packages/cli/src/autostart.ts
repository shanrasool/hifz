// macOS login autostart for the daemon: a per-user LaunchAgent that runs `hifz daemon start`.
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export const LABEL = "dev.hifz.daemon";
export const plistPath = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
// launchd sets XPC_SERVICE_NAME to the job label; `daemon start` uses it to exit 0 when a daemon already runs, so KeepAlive doesn't loop
export const underLaunchd = (env: Record<string, string | undefined>) => env.XPC_SERVICE_NAME === LABEL;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plist(o: { argv: string[]; home: string; path: string }): string {
  const strs = (xs: string[]) => xs.map((x) => `    <string>${esc(x)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strs(o.argv)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HIFZ_HOME</key><string>${esc(o.home)}</string>
    <key>PATH</key><string>${esc(o.path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${esc(join(o.home, "daemon.log"))}</string>
  <key>StandardErrorPath</key><string>${esc(join(o.home, "daemon.log"))}</string>
</dict>
</plist>
`;
}

const launchctl = (...args: string[]) => spawnSync("launchctl", args, { encoding: "utf8" });
const domain = () => `gui/${process.getuid?.() ?? 501}`;

export function autostartStatus(): string {
  if (!existsSync(plistPath())) return `autostart: off (no ${plistPath()})`;
  const r = launchctl("print", `${domain()}/${LABEL}`);
  return `autostart: on (${plistPath()}${r.status === 0 ? ", loaded" : ", not loaded"})`;
}

export function autostartOn(o: { argv: string[]; home: string; path: string; apply: boolean }): string {
  const file = plistPath(), body = plist(o);
  if (!o.apply) return `would write ${file} and load it with launchctl:\n${body}dry run: re-run with --apply.`;
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  launchctl("bootout", `${domain()}/${LABEL}`); // reload if it was already there
  writeFileSync(file, body);
  const r = launchctl("bootstrap", domain(), file);
  if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${(r.stderr || r.stdout).trim()}`);
  return `autostart: on — ${file} loaded; the daemon starts at login and restarts if it crashes.`;
}

export function autostartOff(apply: boolean): string {
  const file = plistPath();
  if (!existsSync(file)) return "autostart: already off";
  if (!apply) return `would unload and delete ${file}\ndry run: re-run with --apply.`;
  launchctl("bootout", `${domain()}/${LABEL}`);
  unlinkSync(file);
  return "autostart: off — LaunchAgent removed (a running daemon keeps running; `hifz daemon stop` stops it).";
}
