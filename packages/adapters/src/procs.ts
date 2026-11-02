// Live process scan: which processes are agents. Listing itself is in @hifz/core platform (ps / PowerShell CIM).
import { listProcesses, normalizeCmdline, platform, processCwds } from "@hifz/core";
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
const SHELL_RX = /^(\S*\/)?(zsh|bash|sh|fish|jq|curl|grep|sed|perl|env|sudo|xargs|timeout|tail|less|cmd|powershell|pwsh)\s/i;
const IGNORE_RX = /Pen\.app|\.pencil\/mcp|--version|--help/;

export function matchAgent(id: AgentId, p: Pick<ProcInfo, "args">): boolean {
  const args = normalizeCmdline(p.args); // Windows: C:\...\claude.exe, node ...\codex\bin\codex.js
  if (SHELL_RX.test(args) || IGNORE_RX.test(args) || MCP_RX.test(args)) return false;
  return AGENT_RX[id].some((rx) => rx.test(args));
}
export const matchAnyAgent = (p: Pick<ProcInfo, "args">) => (Object.keys(AGENT_RX) as AgentId[]).some((id) => matchAgent(id, p));

export const parsePs = platform.parsePsOutput;
/** lsof -Fpn output → pid → cwd */
export const parseLsof = platform.parseLsofCwds;

type Run = (argv: string[]) => Promise<string>;

/** All processes; `cwd` is filled for the ones `wantCwd` selects (default: any known agent). Async on every OS. */
export async function scanProcesses(wantCwd: (p: ProcInfo) => boolean = matchAnyAgent, o: { platform?: NodeJS.Platform; run?: Run } = {}): Promise<ProcInfo[]> {
  const procs = await listProcesses(o);
  const want = procs.filter(wantCwd);
  if (want.length) {
    const cwd = await processCwds(want.map((p) => p.pid), o);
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
