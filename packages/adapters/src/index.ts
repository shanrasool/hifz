// @hifz/adapters — one AgentAdapter per coding agent + live process scan.
import type { AgentAdapter, AgentInfo, LiveSession, ProcInfo, Scope } from "@hifz/core";
import { agyAdapter } from "./agy.ts";
import type { AdapterOpts } from "./base.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import { cursorAdapter } from "./cursor.ts";
import { geminiAdapter } from "./gemini.ts";
import { opencodeAdapter } from "./opencode.ts";
import { descendants } from "./procs.ts";

export type { AdapterOpts } from "./base.ts";
export { claudeAdapter, codexAdapter, opencodeAdapter, geminiAdapter, agyAdapter, cursorAdapter };
export { scanProcesses, matchAgent, matchAnyAgent, descendants, parsePs, parseLsof, AGENT_RX } from "./procs.ts";
export { RULES_BEGIN, RULES_END, RULES_TEXT, rulesBlock } from "./rules.ts";

export function createAdapters(opts: AdapterOpts = {}): AgentAdapter[] {
  return [claudeAdapter(opts), codexAdapter(opts), opencodeAdapter(opts), geminiAdapter(opts), agyAdapter(opts), cursorAdapter(opts)];
}

/** Installed agents + their live processes. `procs` = scanProcesses() output (all processes, cwd filled for agents). */
export async function agentsInfo(adapters: AgentAdapter[], procs: ProcInfo[], scopeOf: (cwd: string) => Scope = () => ({ project: "", area: "" })): Promise<AgentInfo[]> {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  return Promise.all(adapters.map(async (a) => {
    const [det, wiring] = await Promise.all([a.detect(), a.wiring()]);
    const mine = procs.filter((p) => a.matchProcess(p));
    // a matched process whose parent is also matched (same agent) is a worker of that parent: report the top one only
    const tops = mine.filter((p) => { const parent = byPid.get(p.ppid); return !parent || !a.matchProcess(parent); });
    const live: LiveSession[] = await Promise.all(tops.map(async (p) => {
      const cwd = p.cwd ?? "";
      let info: Partial<LiveSession> = {};
      try { info = await a.liveInfo(p, cwd); } catch {}
      const children = descendants(p.pid, procs); // incl. MCP servers and the commands it is running
      return {
        agent: a.id, pid: p.pid, cwd, scope: cwd ? scopeOf(cwd) : { project: "", area: "" },
        ...info,
        children, cpu: p.cpu, rss: p.rss, startedAgo: p.etime,
      };
    }));
    return {
      id: a.id, label: a.label, installed: det.installed,
      ...(det.bin ? { bin: det.bin } : {}), ...(det.version ? { version: det.version } : {}),
      wiring, live, permissionModes: a.permissionModes,
    };
  }));
}
