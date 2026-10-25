// Default process scanner (macOS/Linux `ps` + `lsof`), ported from legacy ui.ts.
import { spawnSync } from "child_process";
import type { ProcInfo } from "@hifz/core";

const sh = (cmd: string, args: string[]) => {
  try { return spawnSync(cmd, args, { encoding: "utf8", timeout: 4000 }).stdout ?? ""; } catch { return ""; }
};

export function psScan(): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const l of sh("ps", ["-axo", "pid=,ppid=,pcpu=,rss=,etime=,args="]).split("\n")) {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (m) out.push({ pid: +m[1], ppid: +m[2], cpu: +m[3], rss: +m[4], etime: m[5], args: m[6] });
  }
  return out;
}

// cwd of many pids in one lsof call
export function lsofCwds(pids: number[]): Map<number, string> {
  const cwd = new Map<number, string>();
  if (!pids.length) return cwd;
  let cur = 0;
  for (const l of sh("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")]).split("\n")) {
    if (l[0] === "p") cur = +l.slice(1);
    else if (l[0] === "n") cwd.set(cur, l.slice(1));
  }
  return cwd;
}
