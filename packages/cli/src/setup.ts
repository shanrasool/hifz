// `hifz init`: find the agents on this machine, wire hifz into them (MCP server, rules block, session-start brief hook)
// and say what's left to do. Interactive on a terminal (Enter accepts everything); --yes for scripts; dry run otherwise.
import type { AgentAdapter, HifzCore, WiringChange } from "@hifz/core";
import { RULES_TEXT } from "@hifz/adapters";
import type { Factories } from "./factories.ts";
import { existsSync } from "fs";
import { claudeMemoryFiles, GLOBAL_RULE_FILES } from "./importers.ts";

export interface SetupIo {
  out(s: string): void;
  isTTY: boolean;
  ask(question: string): Promise<string>; // one line from the user ("" = Enter)
}

export interface SetupOpts { apply: boolean; dryRun: boolean; uninstall: boolean; agents?: string[]; userHome?: string }

const line = (c: WiringChange) => `  ${c.action} ${c.file} — ${c.summary}${c.backup ? ` (backup ${c.backup})` : ""}`;

// after-install notes that need the user (only for agents that were wired)
const NOTES: Record<string, string> = {
  codex: "codex: open Codex and run /hooks once to trust the hifz SessionStart hook (Codex skips new hooks until trusted)",
  cursor: "cursor: global rules live in Cursor's settings; paste the block from `hifz init --print rules` into Settings → Rules",
  agy: "agy: no session hook API; the rules block tells it to call hifz_brief",
};

export async function setup(o: SetupOpts, io: SetupIo, f: Factories, home: string): Promise<number> {
  const mcpCommand = f.mcpCommand();
  const all = await f.adapters();
  const found: { a: AgentAdapter; version?: string }[] = [];
  const missing: string[] = [];
  for (const a of all) {
    if (o.agents && !o.agents.includes(a.id)) continue;
    const d = await a.detect().catch(() => ({ installed: false } as { installed: boolean; version?: string }));
    if (d.installed) found.push({ a, ...(d.version ? { version: d.version } : {}) }); else missing.push(a.id);
  }
  if (o.agents) for (const id of o.agents) if (!all.some((a) => a.id === id)) io.out(`unknown agent '${id}' (known: ${all.map((a) => a.id).join(", ")})\n`);
  if (!found.length) {
    io.out(`no supported agents found${missing.length ? ` (looked for ${missing.join(", ")})` : ""}.\n` +
      "Install one (claude, codex, opencode, gemini, cursor-agent, agy), or wire any MCP client by hand: hifz init --print mcp\n");
    return 1;
  }

  const verb = o.uninstall ? "Unwire" : "Wire";
  const interactive = io.isTTY && !o.apply && !o.dryRun;
  let chosen = found;
  if (!o.apply || interactive) {
    io.out(`found: ${found.map(({ a, version }) => `${a.id}${version ? " " + version : ""}`).join(", ")}` +
      (missing.length ? `   (not installed: ${missing.join(", ")})` : "") + "\n");
  }
  if (interactive) {
    const ans = (await io.ask(`${verb} hifz ${o.uninstall ? "from" : "into"} ${found.map(({ a }) => a.id).join(", ")}? [Y/n, or list the ones you want] `)).trim().toLowerCase();
    if (ans === "n" || ans === "no") { io.out("nothing changed.\n"); return 0; }
    if (ans && ans !== "y" && ans !== "yes") {
      const want = ans.split(/[\s,]+/).filter(Boolean);
      chosen = found.filter(({ a }) => want.includes(a.id));
      if (!chosen.length) { io.out(`none of '${ans}' are installed agents; nothing changed.\n`); return 1; }
    }
  }
  const write = o.apply || interactive;

  for (const { a } of chosen) {
    const changes = o.uninstall ? await a.uninstall({ dryRun: !write }) : await a.install({ dryRun: !write, mcpCommand });
    const real = changes.filter((c) => c.action !== "none");
    io.out(`${a.id}:${real.length ? "" : " already set up"}\n`);
    for (const c of real) io.out(line(c) + "\n");
  }
  if (!write) {
    io.out("dry run: nothing written. Re-run with --yes (or in a terminal) to write these changes.\n");
    return 0;
  }
  if (o.uninstall) { io.out("done. Your memories stay in " + home + ".\n"); return 0; }

  // what runs behind ask/capture, so nobody is surprised by which model gets used
  let brainNote = "";
  try {
    const core: HifzCore = await f.openCore(home);
    try {
      const reg = await f.brains(core), search = reg.choice("search"), capture = reg.choice("capture");
      brainNote = search.provider === "auto"
        ? "LLM: none found for hifz_ask / auto-capture (install the claude or opencode CLI, or set [models] in config.toml); search, brief and write work without one"
        : `LLM: hifz_ask → ${search.provider}${search.model ? "/" + search.model : ""}, capture → ${capture.provider}${capture.model ? "/" + capture.model : ""} (change: hifz models set ...)`;
    } finally { core.shutdown(); }
  } catch {}

  const notes = chosen.map(({ a }) => NOTES[a.id]).filter(Boolean);
  // existing memory worth bringing over
  const userHome = o.userHome ?? "";
  const claudeMem = userHome ? claudeMemoryFiles(userHome).length : 0;
  if (claudeMem) notes.push(`import: ${claudeMem} Claude Code memory files found; bring them over with: hifz import claude`);
  if (userHome && GLOBAL_RULE_FILES(userHome).some((f) => existsSync(f))) notes.push("import: your agent rule files can become shared preferences: hifz import rules");
  io.out(["", "done. Restart your agents to load hifz.", ...(brainNote ? [brainNote] : []), ...notes,
    "next: open an agent in a project; it gets the project brief at session start and can call hifz_search / hifz_write."].join("\n") + "\n");
  return 0;
}

// `hifz init --print <what>`: config for anything init doesn't know about
export function printSnippet(what: string, mcpCommand: string[]): string | null {
  const [command, ...args] = mcpCommand;
  switch (what) {
    case "mcp": case "json":
      return JSON.stringify({ mcpServers: { hifz: { command, args } } }, null, 2) + "\n" +
        "\n# Most MCP clients (Claude Desktop, Windsurf, Cline, Zed, VS Code...) take this under their MCP settings.\n" +
        "# Then add the rules block (hifz init --print rules) to the client's global instructions.\n";
    case "toml":
      return `[mcp_servers.hifz]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
    case "rules":
      return RULES_TEXT + "\n";
    default:
      return null;
  }
}
