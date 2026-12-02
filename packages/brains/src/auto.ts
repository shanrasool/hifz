// provider = "auto": reuse an agent CLI the user already has (and pays for) instead of asking for API keys.
import { existsSync } from "fs";
import type { ModelChoice, ProviderConfig, ProviderKind } from "@hifz/core";

export type Task = "search" | "capture" | "embed";

// preference order; capture runs after every session, so it gets the small model
const ORDER: { kind: ProviderKind; bin: string; model: Partial<Record<Task, string>> }[] = [
  { kind: "claude", bin: "claude", model: { capture: "haiku" } },
  { kind: "opencode", bin: "opencode", model: {} },
];

const found = (bin: string, which: (b: string) => string | null) => (/[\\/]/.test(bin) ? existsSync(bin) : !!which(bin));

// the choice a task actually runs with: "auto" resolves to the first installed agent CLI; null when there is none
export function resolveChoice(task: Task, c: ModelChoice, providers: ProviderConfig[], which: (b: string) => string | null = Bun.which):
  ModelChoice | null {
  if (c.provider !== "auto") return c;
  if (task === "embed") return null; // embedders are never auto-picked from chat CLIs
  for (const o of ORDER) {
    const p = providers.find((x) => x.kind === o.kind);
    if (p && found(p.bin ?? o.bin, which)) return { provider: p.id, model: c.model || o.model[task] || "" };
  }
  return null;
}

export const NO_BRAIN = "no LLM available: install the claude or opencode CLI, or set [models.<task>] in config.toml (see `hifz models`)";
