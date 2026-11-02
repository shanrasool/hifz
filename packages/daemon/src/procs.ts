// Default process scanner for the daemon: async, every OS (see @hifz/core platform).
import { listProcesses, processCwds } from "@hifz/core";
import type { ProcInfo } from "@hifz/core";

export const psScan = (): Promise<ProcInfo[]> => listProcesses();
// cwd of many pids at once (lsof on macOS, /proc on Linux; none on Windows)
export const lsofCwds = (pids: number[]): Promise<Map<number, string>> => processCwds(pids);
