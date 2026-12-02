// Production wiring: real core, adapters, brains, capture and migrate behind the CLI factories.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createVault, migrateLegacy, openCore, type AgentAdapter, type HifzCore, type ModelChoice, type SessionEvent, type WriteResult } from "@hifz/core";
import { BUILTIN_PROVIDER, createBrains, createEmbedder, createStaticEmbedder, extractCandidates, isAutoLesson, isLocalURL, NO_BRAIN, resolveChoice } from "@hifz/brains";
import type { BrainRegistry, CaptureJob, CaptureResult } from "@hifz/daemon";
import { factories, setFactories } from "./factories.ts";

type Task = "search" | "capture" | "embed";

// model choices persist in $HIFZ_HOME/models.json over the config defaults
const savedChoices = (file: string): Partial<Record<Task, ModelChoice>> => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};

function embedder(core: HifzCore) {
  const saved = savedChoices(join(core.config.home, "models.json")).embed ?? core.config.models.embed;
  const choice = saved && resolveChoice("embed", saved, core.config.providers);
  if (!choice?.provider) return null;
  if (choice.provider === BUILTIN_PROVIDER) return createStaticEmbedder({ home: core.config.home, model: choice.model });
  if (!choice.model) return null;
  try { return createEmbedder(choice, core.config.providers); } catch { return null; }
}

function brainRegistry(core: HifzCore): BrainRegistry {
  const file = join(core.config.home, "models.json");
  const saved = savedChoices(file);
  const choices: Record<Task, ModelChoice> = { ...core.config.models, ...saved };
  const brains = createBrains(core.config, { mcpCommand: factories.mcpCommand() });
  return {
    list: () => brains,
    get: (id) => brains.find((b) => b.id === id),
    // "auto" resolves on every call, so installing an agent CLI later just works; unresolved stays "auto" (get() → undefined)
    choice: (t) => resolveChoice(t, choices[t], core.config.providers) ?? choices[t],
    setChoice(t, c) { choices[t] = c; writeFileSync(file, JSON.stringify({ ...saved, [t]: c }, null, 2)); },
  };
}

const eventLine = (e: SessionEvent) =>
  e.type === "user" ? `USER: ${e.text}`
  : e.type === "assistant" ? `ASSISTANT: ${e.text}`
  : e.type === "tool" ? `TOOL ${e.name}: ${e.input}`
  : `RESULT${e.isError ? " (error)" : ""}: ${e.text.slice(0, 400)}`;

// Reads the part of a session's transcript not captured yet, asks the capture brain for candidates, files them in the inbox.
// Lessons the user stated outright (confidence ≥ 0.9) are written straight away. mode "lessons" re-reads the recent
// transcript (ignoring offsets) with the lesson-only prompt, for the self-improvement review.
function captureWorker(d: { core: HifzCore; brains: BrainRegistry; adapters: AgentAdapter[] }) {
  const offsetsFile = join(d.core.config.home, "capture-offsets.json");
  return async (job: CaptureJob): Promise<CaptureResult> => {
    const written: WriteResult[] = [];
    if (!d.core.config.capture.enabled || process.env.HIFZ_BRAIN) return {};
    const adapter = d.adapters.find((a) => a.id === job.agent);
    if (!adapter) throw new Error(`no adapter for ${job.agent}`);
    const session = (await adapter.sessions({ cwd: job.cwd, limit: 50 })).find((s) => s.id === job.sessionId);
    if (!session) throw new Error(`session ${job.sessionId} not found for ${job.agent}`);
    const offsets: Record<string, number> = existsSync(offsetsFile) ? JSON.parse(readFileSync(offsetsFile, "utf8")) : {};
    const key = `${job.agent}:${job.sessionId}`;
    const lessons = job.mode === "lessons";
    const { events, nextByte } = await adapter.transcript(session, { fromByte: lessons ? 0 : offsets[key] ?? 0 });
    const transcript = events.map(eventLine).join("\n");
    if (transcript.length >= d.core.config.capture.minChars) {
      const choice = d.brains.choice("capture");
      const brain = d.brains.get(choice.provider);
      if (!brain) throw new Error(choice.provider === "auto" ? NO_BRAIN : `capture provider '${choice.provider}' not configured`);
      const provider = d.core.config.providers.find((p) => p.id === choice.provider);
      const local = provider?.kind === "openai-compatible" && isLocalURL(provider.baseURL ?? "");
      const scope = d.core.scopeOf(job.cwd);
      const existing = d.core.listMemories({ project: scope.project || undefined, limit: 80 });
      const found = await extractCandidates(brain, choice.model, { transcript, existing, scope, local, mode: lessons ? "lessons" : "capture" });
      const session = { agent: job.agent, id: job.sessionId, cwd: job.cwd };
      const review = found.filter((c) => {
        if (!isAutoLesson(c)) return true;
        try {
          written.push(d.core.write({ ...c.candidate, source: { agent: "capture", via: "inbox", session: job.sessionId } }, scope));
          return false;
        } catch { return true; } // refused (secret, bad input): let the user decide in the inbox
      });
      if (review.length) d.core.inbox.add(review.map((c) => ({ ...c, session })));
    }
    if (!lessons) {
      offsets[key] = nextByte;
      writeFileSync(offsetsFile, JSON.stringify(offsets));
    }
    return { written };
  };
}

async function loadAdapters(): Promise<typeof import("@hifz/adapters")> {
  return await import("@hifz/adapters");
}

setFactories({
  openCore(home) {
    const core = openCore({ home });
    core.setEmbedder(embedder(core));
    return core;
  },
  embedder,
  adapters: async () => (await loadAdapters()).createAdapters(),
  brains: (core) => brainRegistry(core),
  capture: (d) => captureWorker(d),
  migrate({ from, dryRun, core }) {
    if (!dryRun) {
      const r = migrateLegacy(from, core.vault);
      return { ...r, index: core.reindex({ full: true }) };
    }
    const tmp = mkdtempSync(join(tmpdir(), "hifz-migrate-"));
    try { return { dryRun: true, ...migrateLegacy(from, createVault(join(tmp, "vault"))) }; }
    finally { rmSync(tmp, { recursive: true, force: true }); }
  },
});
