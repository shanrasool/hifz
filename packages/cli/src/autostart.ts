// Optional login autostart for the daemon (it also starts on first use, see spawn.ts):
// macOS LaunchAgent, Linux systemd --user unit, Windows Task Scheduler logon task.
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export const LABEL = "dev.hifz.daemon";
export const UNIT = "hifz.service";
export const TASK = "hifz-daemon";

export interface AutostartOpts { argv: string[]; home: string; path: string; apply: boolean; platform?: NodeJS.Platform }

// set by every supervisor we install; `daemon start` then exits 0 when a daemon already runs, so restart policies don't loop.
// launchd also sets XPC_SERVICE_NAME to the job label (older installs only have that).
export const supervised = (env: Record<string, string | undefined>) => env.HIFZ_SUPERVISED === "1" || env.XPC_SERVICE_NAME === LABEL;
export const underLaunchd = supervised; // old name

const sh = (cmd: string, args: string[]) => {
  try { return spawnSync(cmd, args, { encoding: "utf8", windowsHide: true }); }
  catch (e: any) { return { status: -1, stdout: "", stderr: String(e?.message ?? e) } as ReturnType<typeof spawnSync>; }
};
const out = (r: ReturnType<typeof spawnSync>) => String(r.stderr || r.stdout || "").trim();

// ---------- macOS: launchd ----------
export const plistPath = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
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
    <key>HIFZ_SUPERVISED</key><string>1</string>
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
const domain = () => `gui/${process.getuid?.() ?? 501}`;

// ---------- Linux: systemd --user ----------
export const unitPath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", UNIT);
const sdQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\])/g, "\\$1")}"`);

export function systemdUnit(o: { argv: string[]; home: string; path: string }): string {
  return `[Unit]
Description=hifz memory daemon
After=default.target

[Service]
ExecStart=${o.argv.map(sdQuote).join(" ")}
Environment=${sdQuote(`HIFZ_HOME=${o.home}`)}
Environment=HIFZ_SUPERVISED=1
Environment=${sdQuote(`PATH=${o.path}`)}
Restart=on-failure
RestartSec=30
StandardOutput=append:${o.home}/daemon.log
StandardError=append:${o.home}/daemon.log

[Install]
WantedBy=default.target
`;
}

// ---------- Windows: Task Scheduler ----------
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;
// hidden window: the daemon is a console program, and a logon task would otherwise leave a console open
export function windowsTaskCommand(o: { argv: string[]; home: string }): string {
  const [exe, ...args] = o.argv;
  const ps = `$env:HIFZ_HOME=${psQuote(o.home)};$env:HIFZ_SUPERVISED='1';` +
    `Start-Process -WindowStyle Hidden -FilePath ${psQuote(exe!)} -ArgumentList ${args.map((a) => psQuote(`"${a}"`)).join(",")}`;
  return `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "${ps.replace(/"/g, '\\"')}"`;
}

// ---------- dispatch ----------
export function autostartStatus(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") {
    if (!existsSync(plistPath())) return `autostart: off (no ${plistPath()})`;
    return `autostart: on (${plistPath()}${sh("launchctl", ["print", `${domain()}/${LABEL}`]).status === 0 ? ", loaded" : ", not loaded"})`;
  }
  if (platform === "win32") {
    const r = sh("schtasks", ["/Query", "/TN", TASK]);
    return r.status === 0 ? `autostart: on (Task Scheduler task ${TASK})` : "autostart: off";
  }
  if (!existsSync(unitPath())) return `autostart: off (no ${unitPath()})`;
  const r = sh("systemctl", ["--user", "is-enabled", UNIT]);
  return `autostart: on (${unitPath()}, ${r.status === 0 ? "enabled" : "not enabled"})`;
}

export function autostartOn(o: AutostartOpts): string {
  const platform = o.platform ?? process.platform;
  if (platform === "darwin") {
    const file = plistPath(), body = plist(o);
    if (!o.apply) return `would write ${file} and load it with launchctl:\n${body}dry run: re-run with --apply.`;
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    sh("launchctl", ["bootout", `${domain()}/${LABEL}`]); // reload if it was already there
    writeFileSync(file, body);
    const r = sh("launchctl", ["bootstrap", domain(), file]);
    if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${out(r)}`);
    return `autostart: on — ${file} loaded; the daemon starts at login and restarts if it crashes.`;
  }
  if (platform === "win32") {
    const tr = windowsTaskCommand(o);
    const args = ["/Create", "/F", "/SC", "ONLOGON", "/RL", "LIMITED", "/TN", TASK, "/TR", tr];
    if (!o.apply) return `would create a Task Scheduler logon task:\n  schtasks ${args.slice(0, -1).join(" ")} "${tr}"\ndry run: re-run with --apply.`;
    const r = sh("schtasks", args);
    if (r.status !== 0) throw new Error(`schtasks failed: ${out(r)}`);
    sh("schtasks", ["/Run", "/TN", TASK]);
    return `autostart: on — Task Scheduler task ${TASK} starts the daemon at logon.`;
  }
  const file = unitPath(), body = systemdUnit(o);
  if (!o.apply) return `would write ${file} and enable it with systemctl --user:\n${body}dry run: re-run with --apply.`;
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, body);
  sh("systemctl", ["--user", "daemon-reload"]);
  const r = sh("systemctl", ["--user", "enable", "--now", UNIT]);
  if (r.status !== 0) throw new Error(`systemctl --user enable failed: ${out(r)} (no systemd? the daemon still starts on first use)`);
  return `autostart: on — ${file} enabled; the daemon starts at login and restarts if it crashes.`;
}

export function autostartOff(apply: boolean, platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") {
    const file = plistPath();
    if (!existsSync(file)) return "autostart: already off";
    if (!apply) return `would unload and delete ${file}\ndry run: re-run with --apply.`;
    sh("launchctl", ["bootout", `${domain()}/${LABEL}`]);
    unlinkSync(file);
    return "autostart: off — LaunchAgent removed (a running daemon keeps running; `hifz daemon stop` stops it).";
  }
  if (platform === "win32") {
    if (sh("schtasks", ["/Query", "/TN", TASK]).status !== 0) return "autostart: already off";
    if (!apply) return `would delete Task Scheduler task ${TASK}\ndry run: re-run with --apply.`;
    sh("schtasks", ["/Delete", "/F", "/TN", TASK]);
    return "autostart: off — logon task removed (a running daemon keeps running; `hifz daemon stop` stops it).";
  }
  const file = unitPath();
  if (!existsSync(file)) return "autostart: already off";
  if (!apply) return `would disable and delete ${file}\ndry run: re-run with --apply.`;
  sh("systemctl", ["--user", "disable", UNIT]);
  unlinkSync(file);
  sh("systemctl", ["--user", "daemon-reload"]);
  return "autostart: off — unit removed (a running daemon keeps running; `hifz daemon stop` stops it).";
}
