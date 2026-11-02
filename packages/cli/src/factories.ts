// Where the CLI gets real core / adapters / brains. The integrator wires the real implementations here
// (or calls setFactories() before main()); tests inject fakes the same way.
import { join } from "path";
import { HifzError } from "@hifz/core";
import type { AgentAdapter, Embedder, HifzCore, ProcInfo } from "@hifz/core";
import { psScan, type BrainRegistry, type CaptureJob, type CaptureResult } from "@hifz/daemon";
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
  scanProcesses(): ProcInfo[];
  migrate(o: { from: string; dryRun: boolean; core: HifzCore }): unknown | Promise<unknown>;
  mcpCommand(): string[]; // how agents start `hifz mcp`
}

const notWired = (name: string) => (): never => {
  throw new HifzError("unavailable", `${name} is not wired into this build (integrator: setFactories({ ${name} }) in packages/cli/src/factories.ts)`);
};

export const MAIN = join(import.meta.dir, "main.ts");

export const factories: Factories = {
  openCore: notWired("openCore"),
  adapters: notWired("adapters"),
  brains: notWired("brains"),
  capture: () => undefined,
  embedder: () => null,
  scanProcesses: psScan,
  migrate: notWired("migrate"),
  // process.execPath is bun's versioned Cellar path on Homebrew, which breaks on upgrade; prefer the PATH shim
  mcpCommand: () => [Bun.which("bun") ?? process.execPath, MAIN, "mcp"],
};

export function setFactories(p: Partial<Factories>) { Object.assign(factories, p); }
