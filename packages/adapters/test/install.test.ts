// install / uninstall / wiring for every adapter against a fake home.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { AgentAdapter } from "@hifz/core";
import { createAdapters } from "../src/index.ts";
import { MCP, makeHome, noExec, snapshot } from "./helpers.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

let home: string, ads: Record<string, AgentAdapter>;
beforeEach(() => {
  home = makeHome();
  ads = Object.fromEntries(createAdapters({ home, exec: noExec, path: "/nonexistent" }).map((a) => [a.id, a]));
});
afterEach(() => rmQuiet(home));
const read = (p: string) => readFileSync(join(home, p), "utf8");
const json = (p: string) => JSON.parse(read(p));

describe("every adapter", () => {
  for (const id of ["claude", "codex", "opencode", "gemini", "agy", "cursor"]) {
    test(`${id}: dry run touches nothing, real install wires, second install is a no-op, uninstall unwires`, async () => {
      const a = ads[id];
      expect((await a.wiring()).mcp).toBe(false);
      const before = snapshot(home);
      const dry = await a.install({ dryRun: true, mcpCommand: MCP });
      expect(dry.some((c) => c.action !== "none")).toBe(true);
      expect(snapshot(home)).toEqual(before);

      const real = await a.install({ dryRun: false, mcpCommand: MCP });
      expect(real.map((c) => [c.file, c.action])).toEqual(dry.map((c) => [c.file, c.action]));
      for (const c of real) if (c.action === "modify") expect(existsSync(c.backup!)).toBe(true);
      const w = await a.wiring();
      expect(w.mcp).toBe(true);
      expect(w.rules).toBe(id !== "cursor");
      expect(w.hooks).toBe(id === "agy" ? null : true); // session-start brief everywhere but Antigravity

      const again = await a.install({ dryRun: false, mcpCommand: MCP });
      expect(again.every((c) => c.action === "none")).toBe(true);

      const un = await a.uninstall({ dryRun: false });
      expect(un.some((c) => c.action === "modify")).toBe(true);
      const w2 = await a.wiring();
      expect([w2.mcp, w2.rules]).toEqual([false, false]);
      if (id !== "agy") expect(w2.hooks).toBe(false);
      expect((await a.uninstall({ dryRun: false })).every((c) => c.action === "none")).toBe(true);
    });
  }
});

test("codex/gemini/cursor/opencode: session-start hook files, others' hooks kept", async () => {
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex/hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "mine.sh" }] }] } }));
  await ads.codex.install({ dryRun: false, mcpCommand: MCP });
  const cx = json(".codex/hooks.json").hooks.SessionStart;
  expect(cx[0].hooks[0].command).toBe("mine.sh");
  expect(cx[1]).toMatchObject({ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", timeout: 15 }] });
  expect(cx[1].hooks[0].command).toMatch(/ hook codex-start$/);

  await ads.gemini.install({ dryRun: false, mcpCommand: MCP });
  const g = json(".gemini/settings.json");
  expect(g.mcpServers.hifz).toBeDefined();
  expect(g.hooks.SessionStart[0]).toMatchObject({ matcher: "", hooks: [{ type: "command", timeout: 15000, name: "hifz-brief" }] });

  await ads.cursor.install({ dryRun: false, mcpCommand: MCP });
  const cu = json(".cursor/hooks.json");
  expect(cu.version).toBe(1);
  expect(cu.hooks.sessionStart).toHaveLength(1);
  expect(cu.hooks.sessionStart[0].command).toMatch(/ hook cursor-start$/);

  await ads.opencode.install({ dryRun: false, mcpCommand: MCP });
  const plugin = read(".config/opencode/plugin/hifz.js");
  expect(plugin).toContain("experimental.chat.system.transform");
  expect(plugin).toContain(JSON.stringify(MCP.slice(0, -1)));
  await ads.opencode.uninstall({ dryRun: false });
  expect(existsSync(join(home, ".config/opencode/plugin/hifz.js"))).toBe(false);

  await ads.codex.uninstall({ dryRun: false });
  expect(json(".codex/hooks.json").hooks.SessionStart).toEqual([{ matcher: "startup", hooks: [{ type: "command", command: "mine.sh" }] }]);
});

test("claude: mcp entry, rules replace legacy block in place, hooks replace legacy mem hooks and keep others", async () => {
  const before = read(".claude.json");
  await ads.claude.install({ dryRun: false, mcpCommand: MCP });
  const cj = json(".claude.json");
  expect(cj.mcpServers.hifz).toEqual({ type: "stdio", command: MCP[0], args: MCP.slice(1), env: {} });
  expect(cj.mcpServers.mem).toBeDefined(); // legacy MCP left for the user to remove after migrate
  expect(cj.numStartups).toBe(3);
  expect(read(".claude.json").startsWith('{\n  "numStartups": 3')).toBe(true); // 2-space formatting kept
  expect(readFileSync(join(home, ".claude.json.bak-hifz"), "utf8")).toBe(before);

  const md = read(".claude/CLAUDE.md");
  expect(md).toContain("<!-- hifz-begin -->");
  expect(md).not.toContain("mem-begin");
  expect(md.indexOf("Prefer small diffs")).toBeLessThan(md.indexOf("hifz-begin"));
  expect(md.indexOf("hifz-end")).toBeLessThan(md.indexOf("Keep answers short"));
  expect(md).toContain("hifz_search");

  const st = json(".claude/settings.json");
  const cmds = (ev: string) => st.hooks[ev].flatMap((g: any) => g.hooks.map((h: any) => h.command));
  expect(cmds("SessionStart")).toEqual(["/usr/local/bin/bun /opt/hifz/packages/cli/src/main.ts hook claude-start"]);
  expect(cmds("Stop")).toEqual(["/usr/local/bin/notify-done.sh", "/usr/local/bin/bun /opt/hifz/packages/cli/src/main.ts hook claude-stop"]);
  expect(st.hooks.SessionStart[0].matcher).toBe("startup|resume|clear|compact");
  expect(st.autoMemoryEnabled).toBe(false);

  await ads.claude.uninstall({ dryRun: false });
  const st2 = json(".claude/settings.json");
  expect(st2.hooks.SessionStart).toBeUndefined();
  expect(st2.hooks.Stop.flatMap((g: any) => g.hooks.map((h: any) => h.command))).toEqual(["/usr/local/bin/notify-done.sh"]);
  expect(json(".claude.json").mcpServers.hifz).toBeUndefined();
  const md2 = read(".claude/CLAUDE.md");
  expect(md2).not.toContain("hifz-begin");
  expect(md2).toContain("Keep answers short");
});

test("codex: TOML table appended, sub-tables of other servers untouched, uninstall restores text", async () => {
  const before = read(".codex/config.toml");
  await ads.codex.install({ dryRun: false, mcpCommand: MCP });
  const t = read(".codex/config.toml");
  expect(t).toContain(`[mcp_servers.hifz]\ncommand = "/usr/local/bin/bun"\nargs = ["/opt/hifz/packages/cli/src/main.ts", "mcp"]\n`);
  expect(t.startsWith(before.trimEnd())).toBe(true);
  // reinstall with another command replaces the table in place
  await ads.codex.install({ dryRun: false, mcpCommand: ["hifz", "mcp"] });
  const t2 = read(".codex/config.toml");
  expect(t2.match(/\[mcp_servers\.hifz\]/g)!.length).toBe(1);
  expect(t2).toContain(`command = "hifz"\nargs = ["mcp"]`);
  await ads.codex.uninstall({ dryRun: false });
  expect(read(".codex/config.toml").trimEnd()).toBe(before.trimEnd());
  expect(read(".codex/AGENTS.md")).not.toContain("mem-begin"); // legacy block was replaced, then hifz block removed
});

test("opencode / gemini / agy / cursor MCP entry shapes", async () => {
  for (const a of Object.values(ads)) await a.install({ dryRun: false, mcpCommand: MCP });
  expect(json(".config/opencode/opencode.json").mcp.hifz).toEqual({ type: "local", command: MCP, enabled: true });
  expect(json(".config/opencode/opencode.json").mcp.mem).toBeDefined();
  expect(json(".gemini/settings.json").mcpServers.hifz).toEqual({ command: MCP[0], args: MCP.slice(1) });
  expect(json(".gemini/config/mcp_config.json").mcpServers.hifz).toEqual({ command: MCP[0], args: MCP.slice(1) });
  expect(realpathSync(join(home, ".gemini/antigravity/mcp_config.json"))).toBe(realpathSync(join(home, ".gemini/config/mcp_config.json")));
  expect(json(".cursor/mcp.json").mcpServers).toEqual({ "remote-demo": { url: "https://example.invalid/mcp" }, hifz: { command: MCP[0], args: MCP.slice(1) } });
  const g = read(".gemini/GEMINI.md");
  expect(g.match(/hifz-begin/g)!.length).toBe(1); // gemini + agy share the file: one block
});

test("install into an empty home creates files without backups", async () => {
  const empty = makeHome();
  rmSync(join(empty, ".gemini"), { recursive: true });
  const [gem] = createAdapters({ home: empty, exec: noExec }).filter((a) => a.id === "gemini");
  const ch = await gem.install({ dryRun: false, mcpCommand: MCP });
  expect(ch.map((c) => c.action)).toEqual(["create", "create"]);
  expect(ch.every((c) => !c.backup)).toBe(true);
  expect(JSON.parse(readFileSync(join(empty, ".gemini/settings.json"), "utf8")).mcpServers.hifz.command).toBe(MCP[0]);
  rmQuiet(empty);
});

test("unparseable JSON is left untouched", async () => {
  const { writeFileSync } = await import("fs");
  writeFileSync(join(home, ".cursor/mcp.json"), "{ // comment\n}");
  const ch = await ads.cursor.install({ dryRun: false, mcpCommand: MCP });
  expect(ch[0].action).toBe("none");
  expect(ch[0].summary).toContain("not valid JSON");
  expect(read(".cursor/mcp.json")).toBe("{ // comment\n}");
});
