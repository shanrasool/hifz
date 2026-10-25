import type { AgentAdapter, Brain, Embedder, HifzCore, ModelChoice, ProcInfo } from "@hifz/core";

export type ModelTask = "search" | "capture" | "embed";
export const MODEL_TASKS: ModelTask[] = ["search", "capture", "embed"];

export interface BrainRegistry {
  list(): Brain[];
  get(id: string): Brain | undefined;
  choice(task: ModelTask): ModelChoice;
  setChoice(task: ModelTask, c: ModelChoice): void;
}

// body of POST /v1/capture; one job per agent session, deduped while queued
export interface CaptureJob { agent: string; sessionId: string; transcriptPath?: string; cwd: string }

export interface DaemonOptions {
  home: string;
  port?: number; // default core.config.daemon.port; 0 = any free port
  core: HifzCore;
  adapters: AgentAdapter[];
  brains: BrainRegistry;
  capture?: (job: CaptureJob) => Promise<void>;
  embedder?: Embedder | null; // background-embeds new memories/chunks for hybrid search
  scanProcesses: () => ProcInfo[];
  mcpCommand?: string[]; // passed to brains in AskContext; default ["hifz", "mcp"]
  agentPollMs?: number; // default 3000
  sessionPollMs?: number; // default 60000
  wiringTtlMs?: number; // detect()/wiring() cache, default 60000
}

export interface DaemonHandle { url: string; port: number; token: string; stop(): Promise<void> }

export interface DaemonInfo { port: number; pid: number; token: string; version: string }

export const VERSION = "0.1.0";
