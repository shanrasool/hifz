// Live process scan (ps + one lsof call for cwds), ported from legacy ui.ts.
import { spawnSync } from "child_process";
import type { AgentId, ProcInfo } from "@hifz/core";

export const AGENT_RX: Record<AgentId, RegExp[]> = {
  claude: [/(^|\/)claude( |$)/],
  // interactive TUI / exec, plus the shared app-server daemon that hosts TUI/Desktop threads
  codex: [/(^|\/)codex( |$)(?!app-server|mcp-server|sandbox|exec-server)/, /(^|\/)codex app-server --listen/],
  opencode: [/(^|\/)opencode( |$)(?!mcp|serve|acp)/],
  gemini: [/(^|\/)gemini( |$)(?!mcp)|(^|\/)gemini-cli(\/| |$)/],
  agy: [/(^|\/)agy( |$)(?!mcp|mic-serve|remote-control)/, /Antigravity\.app\/Contents\/MacOS\/(Electron|Antigravity)$/],
  cursor: [/(^|\/)cursor-agent( |$)/, /Cursor\.app\/Contents\/MacOS\/Cursor$/],
};
export const MCP_RX = /mcp-server|mem\.ts mcp|hifz(\.ts)? mcp|modelcontextprotocol|mcp-remote|-mcp(\s|$)/i;
const SHELL_RX = /^(\S*\/)?(zsh|bash|sh|fish|jq|curl|grep|sed|perl|env|sudo|xargs|timeout|tail|less)\s/;
const IGNORE_RX = /Pen\.app|\.pencil\/mcp|--version|--help/;

export function matchAgent(id: AgentId, p: Pick<ProcInfo, "args">): boolean {
  if (SHELL_RX.test(p.args) || IGNORE_RX.test(p.args) || MCP_RX.test(p.args)) return false;
  return AGENT_RX[id].some((rx) => rx.test(p.args));
}
export const matchAnyAgent = (p: Pick<ProcInfo, "args">) => (Object.keys(AGENT_RX) as AgentId[]).some((id) => matchAgent(id, p));

export function parsePs(out: string): ProcInfo[] {
  const procs: ProcInfo[] = [];
  for (const l of out.split("\n")) {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (m) procs.push({ pid: +m[1], ppid: +m[2], cpu: +m[3], rss: +m[4], etime: m[5], args: m[6] });
  }
  return procs;
}

/** lsof -Fpn output → pid → cwd */
export function parseLsof(out: string): Map<number, string> {
  const cwd = new Map<number, string>();
  let cur = 0;
  for (const l of out.split("\n")) {
    if (l[0] === "p") cur = +l.slice(1);
    else if (l[0] === "n" && cur) cwd.set(cur, l.slice(1));
  }
  return cwd;
}

type Sh = (cmd: string, args: string[]) => string;
const sh: Sh = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", timeout: 4000 }).stdout ?? "";

/** All processes; `cwd` is filled for the ones `wantCwd` selects (default: any known agent). */
export function scanProcesses(wantCwd: (p: ProcInfo) => boolean = matchAnyAgent, run: Sh = sh): ProcInfo[] {
  const procs = parsePs(run("ps", ["-axo", "pid=,ppid=,pcpu=,rss=,etime=,args="]));
  const want = procs.filter(wantCwd);
  if (want.length) {
    const cwd = parseLsof(run("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", want.map((p) => p.pid).join(",")]));
    for (const p of want) { const c = cwd.get(p.pid); if (c) p.cwd = c; }
  }
  return procs;
}

/** Descendants of `pid` (depth ≤ 5), MCP servers and shell wrappers included. */
export function descendants(pid: number, procs: ProcInfo[]): ProcInfo[] {
  const kids = new Map<number, ProcInfo[]>();
  for (const p of procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)!).push(p);
  const walk = (id: number, depth: number): ProcInfo[] => depth > 4 ? [] : (kids.get(id) ?? []).flatMap((k) => [k, ...walk(k.pid, depth + 1)]);
  return walk(pid, 0);
}
