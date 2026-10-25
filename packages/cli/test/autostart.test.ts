import { describe, expect, test } from "bun:test";
import { LABEL, plist, underLaunchd } from "../src/autostart.ts";

describe("autostart", () => {
  test("plist runs the daemon with HIFZ_HOME and PATH, escaped", () => {
    const x = plist({ argv: ["/opt/homebrew/bin/bun", "/a&b/main.ts", "daemon", "start"], home: "/h/.hifz", path: "/usr/bin:/bin" });
    expect(x).toContain(`<string>${LABEL}</string>`);
    expect(x).toContain("<string>/a&amp;b/main.ts</string>");
    expect(x).toContain("<key>HIFZ_HOME</key><string>/h/.hifz</string>");
    expect(x).toContain("<key>SuccessfulExit</key><false/>");
    expect(x).toContain("/h/.hifz/daemon.log");
  });
  test("launchd detection by job label", () => {
    expect(underLaunchd({ XPC_SERVICE_NAME: LABEL })).toBe(true);
    expect(underLaunchd({})).toBe(false);
  });
});
