// @hifz/brains — LLM providers (claude, opencode, openai-compatible), embedders, capture extraction, embedding bake-off.
import type { Brain, HifzConfig, ProviderConfig } from "@hifz/core";
import { ClaudeBrain } from "./claude.ts";
import { OpencodeBrain } from "./opencode.ts";
import { OpenAIBrain } from "./openai.ts";

export function createBrain(p: ProviderConfig, opts: { mcpCommand?: string[] } = {}): Brain {
  switch (p.kind) {
    case "claude": return new ClaudeBrain(p);
    case "opencode": return new OpencodeBrain(p, opts.mcpCommand ?? null);
    case "openai-compatible": return new OpenAIBrain(p);
  }
}

// One brain per configured provider. opts.mcpCommand lets opencode start its server with the hifz MCP already wired.
export function createBrains(config: HifzConfig, opts: { mcpCommand?: string[] } = {}): Brain[] {
  return config.providers.map((p) => createBrain(p, opts));
}

// Kills helper processes (opencode serve). Call on daemon shutdown.
export function disposeBrains(brains: Brain[]): void {
  for (const b of brains) (b as { dispose?: () => void }).dispose?.();
}

export { ClaudeBrain, CLAUDE_MODELS, CLAUDE_READ_TOOLS, claudeAskArgs, claudeCompleteArgs, claudeStreamParser, mcpConfigJson } from "./claude.ts";
export { OpencodeBrain, OPENCODE_READ_TOOLS, opencodeConfig, opencodeEventMapper, providerModels, splitModel } from "./opencode.ts";
export { OpenAIBrain, MAX_STEPS, llamaServerCommand, v1Base, isOllama, isLocalURL } from "./openai.ts";
export { createEmbedder, embedPrefix, QWEN3_QUERY } from "./embed.ts";
export { BUILTIN_PROVIDER, STATIC_DEFAULT, WordPiece, createStaticEmbedder, ensureStaticModel, loadStaticModel, modelDir } from "./static.ts";
export { extractCandidates, parseCandidates, buildCapturePrompt, redact, hasSecret, isAutoLesson, CAPTURE_SYSTEM, LESSON_SYSTEM, AUTO_LESSON_CONFIDENCE } from "./capture.ts";
export { runBakeoff, deriveQueries } from "./bakeoff.ts";
export { ASK_SYSTEM, parseCitations } from "./prompt.ts";
export { runTool, TOOL_DEFS, retrieveContext } from "./tools.ts";
export { resolveChoice, NO_BRAIN } from "./auto.ts";
