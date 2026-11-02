// Where the CLI gets real core / adapters / brains. The integrator wires the real implementations here
// (or calls setFactories() before main()); tests inject fakes the same way.
import { join } from "path";
import { HifzError } from "@hifz/core";
import type { AgentAdapter, Embedder, HifzCore, ProcInfo } from "@hifz/core";
import { psScan, type BrainRegistry, type HifzClient, type CaptureJob, type CaptureResult } from "@hifz/daemon";
type CaptureFn = (job: CaptureJob) => Promise<void | CaptureResult>;

export interface Factories {
  openCore(home: string): HifzCore | Promise<HifzCore>;
  adapters(): AgentAdapter[] | Promise<AgentAdapter[]>;
  brains(core: HifzCore): BrainRegistry | Promise<BrainRegistry>;
  // auto-capture worker for the daemon; undefined = capture disabled
  capture(d: { core: HifzCore; brains: BrainRegistry; adapters: AgentAdapter[] }):
    CaptureFn | undefined | Promise<CaptureFn | undefined>;
  // embedder for hybrid search (models.embed); null = keyword-only
  embedder(core: HifzCore): Embedder | null;
  scanProcesses(): ProcInfo[] | Promise<ProcInfo[]>;
  migrate(o: { from: string; dryRun: boolean; core: HifzCore }): unknown | Promise<unknown>;
  mcpCommand(): string[]; // how agents start `hifz mcp`
  // start a detached daemon and return a client once it answers (null = didn't come up)
  spawnDaemon(home: string, env: Record<string, string | undefined>): Promise<HifzClient | null>;
}

const notWired = (name: string) => (): never => {
  throw new HifzError("unavailable", `${name} is not wired into this build (integrator: setFactories({ ${name} }) in packages/cli/src/factories.ts)`);
};

export const MAIN = join(import.meta.dir, "main.ts");

// running as a `bun build --compile` binary: sources live in bun's virtual fs, the binary is process.execPath
export const COMPILED = import.meta.dir.startsWith("/$bunfs") || /^[A-Za-z]:[\\/]~BUN/.test(import.meta.dir);

// argv prefix that runs this same hifz again: the binary itself, or bun + main.ts from a checkout.
// process.execPath is bun's versioned Cellar path on Homebrew, which breaks on upgrade; prefer the PATH shim.
export const selfArgv = (): string[] => COMPILED ? [process.execPath] : [Bun.which("bun") ?? process.execPath, MAIN];

export const factories: Factories = {
  openCore: notWired("openCore"),
  adapters: notWired("adapters"),
  brains: notWired("brains"),
  capture: () => undefined,
  embedder: () => null,
  scanProcesses: psScan,
  migrate: notWired("migrate"),
  mcpCommand: () => [...selfArgv(), "mcp"],
  spawnDaemon: async (home, env) => (await (await import("./spawn.ts")).spawnDaemon({ home, env })).client,
};

export function setFactories(p: Partial<Factories>) { Object.assign(factories, p); }
