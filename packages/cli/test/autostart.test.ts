import { describe, expect, test } from "bun:test";
import { join } from "path";
import { autostartOn, LABEL, plist, supervised, systemdUnit, windowsTaskCommand } from "../src/autostart.ts";

describe("autostart", () => {
  test("plist runs the daemon with HIFZ_HOME and PATH, escaped", () => {
    const x = plist({ argv: ["/opt/homebrew/bin/bun", "/a&b/main.ts", "daemon", "start"], home: "/h/.hifz", path: "/usr/bin:/bin" });
    expect(x).toContain(`<string>${LABEL}</string>`);
    expect(x).toContain("<string>/a&amp;b/main.ts</string>");
    expect(x).toContain("<key>HIFZ_HOME</key><string>/h/.hifz</string>");
    expect(x).toContain("<key>HIFZ_SUPERVISED</key><string>1</string>");
    expect(x).toContain("<key>SuccessfulExit</key><false/>");
    expect(x).toContain(join("/h/.hifz", "daemon.log"));
  });
  test("systemd unit quotes paths with spaces", () => {
    const u = systemdUnit({ argv: ["/home/a/my bin/hifz", "daemon", "start"], home: "/home/a/.hifz", path: "/usr/bin:/bin" });
    expect(u).toContain('ExecStart="/home/a/my bin/hifz" daemon start');
    expect(u).toContain("Environment=HIFZ_HOME=/home/a/.hifz");
    expect(u).toContain("Environment=HIFZ_SUPERVISED=1");
    expect(u).toContain("Restart=on-failure");
    expect(u).toContain("WantedBy=default.target");
  });
  test("windows logon task starts the daemon hidden with HIFZ_HOME", () => {
    const c = windowsTaskCommand({ argv: ["C:\\Users\\o'b\\hifz.exe", "daemon", "start"], home: "C:\\Users\\o'b\\.hifz" });
    expect(c.startsWith("powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command ")).toBe(true);
    expect(c).toContain("$env:HIFZ_HOME='C:\\Users\\o''b\\.hifz'");
    expect(c).toContain("Start-Process -WindowStyle Hidden -FilePath 'C:\\Users\\o''b\\hifz.exe'");
  });
  test("dry runs describe each OS without touching anything", () => {
    const o = { argv: ["/x/hifz", "daemon", "start"], home: "/h", path: "/usr/bin", apply: false };
    expect(autostartOn({ ...o, platform: "darwin" })).toContain("launchctl");
    expect(autostartOn({ ...o, platform: "linux" })).toContain("systemctl --user");
    expect(autostartOn({ ...o, platform: "win32" })).toContain("schtasks /Create");
  });
  test("supervisor detection", () => {
    expect(supervised({ XPC_SERVICE_NAME: LABEL })).toBe(true);
    expect(supervised({ HIFZ_SUPERVISED: "1" })).toBe(true);
    expect(supervised({})).toBe(false);
  });
});
