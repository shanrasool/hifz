import type { AgentAdapter, Brain, Embedder, HifzCore, ModelChoice, ProcInfo, WriteResult } from "@hifz/core";

export type ModelTask = "search" | "capture" | "embed";
export const MODEL_TASKS: ModelTask[] = ["search", "capture", "embed"];

export interface BrainRegistry {
  list(): Brain[];
  get(id: string): Brain | undefined;
  choice(task: ModelTask): ModelChoice;
  setChoice(task: ModelTask, c: ModelChoice): void;
}

// body of POST /v1/capture; one job per agent session, deduped while queued
// mode "lessons" = re-read the session's recent transcript for mistakes only (self-improvement review), ignoring capture offsets
export interface CaptureJob { agent: string; sessionId: string; transcriptPath?: string; cwd: string; mode?: "capture" | "lessons" }
// high-confidence lessons are written straight to the vault; the rest land in the inbox
export interface CaptureResult { written?: WriteResult[] }

export interface DaemonOptions {
  home: string;
  port?: number; // default core.config.daemon.port; 0 = any free port
  core: HifzCore;
  adapters: AgentAdapter[];
  brains: BrainRegistry;
  capture?: (job: CaptureJob) => Promise<void | CaptureResult>;
  embedder?: Embedder | null; // background-embeds new memories/chunks for hybrid search
  scanProcesses: () => ProcInfo[] | Promise<ProcInfo[]>;
  mcpCommand?: string[]; // passed to brains in AskContext; default ["hifz", "mcp"]
  agentPollMs?: number; // default 3000
  sessionPollMs?: number; // default 60000
  wiringTtlMs?: number; // detect()/wiring() cache, default 60000
  killProcess?: (pid: number, sig: NodeJS.Signals) => void; // stopping live agents; default process.kill
  killGraceMs?: number; // SIGTERM → SIGKILL, default 5000
  onShutdown?: () => void; // POST /v1/shutdown asks the host process to stop (portable `hifz daemon stop`; Windows has no SIGTERM)
}

export interface DaemonHandle { url: string; port: number; token: string; stop(): Promise<void> }

export interface DaemonInfo { port: number; pid: number; token: string; version: string }

export const VERSION = "0.1.0";
