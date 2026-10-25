// Shared adapter scaffolding: options, binary detection, permission-mode → flag lookup, launch env.
import { existsSync, realpathSync, statSync } from "fs";
import { join } from "path";
import type { AgentId, LaunchSpec, PermissionMode, PermissionModeInfo, RunRequest, Scope } from "@hifz/core";
import { HifzError } from "@hifz/core";
import { execDefault, type Exec } from "./util.ts";

export interface AdapterOpts {
  home?: string; // default $HOME; tests pass a temp dir
  path?: string; // PATH used to find binaries (default process.env.PATH + common install dirs under home)
  exec?: Exec; // runs `<bin> --version`; injectable for tests
  bins?: Partial<Record<AgentId, string>>; // explicit binary overrides
  scopeOf?: (cwd: string) => Scope;
  knownDirs?: () => string[]; // e.g. project roots; used to reverse Gemini's sha256(cwd) project hashes
}

export interface Ctx { home: string; path: string; exec: Exec; bins: Partial<Record<AgentId, string>>; scopeOf: (cwd: string) => Scope; knownDirs: () => string[] }

export function makeCtx(o: AdapterOpts = {}): Ctx {
  const home = o.home ?? process.env.HOME ?? "";
  const extra = [join(home, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", join(home, ".bun/bin")];
  return {
    home,
    path: o.path ?? [process.env.PATH ?? "", ...extra].filter(Boolean).join(":"),
    exec: o.exec ?? execDefault,
    bins: o.bins ?? {},
    scopeOf: o.scopeOf ?? (() => ({ project: "", area: "" })),
    knownDirs: o.knownDirs ?? (() => []),
  };
}

export function which(ctx: Ctx, names: string[]): string | undefined {
  for (const n of names) {
    if (n.includes("/")) { if (existsSync(n)) return n; continue; }
    for (const d of ctx.path.split(":")) if (d && existsSync(join(d, n))) return join(d, n);
  }
  return undefined;
}

/** `<bin> --version`, first version-looking token of the output. Cached until the resolved binary changes
 * (some CLIs take ~1s to print a version). */
const versions = new Map<string, { stamp: string; v?: string }>();
const binStamp = (bin: string) => { try { const r = realpathSync(bin); return `${r}:${statSync(r).mtimeMs}`; } catch { return bin; } };
export async function versionOf(ctx: Ctx, bin: string): Promise<string | undefined> {
  const stamp = binStamp(bin), hit = versions.get(bin);
  if (hit && hit.stamp === stamp) return hit.v;
  let v: string | undefined;
  try { v = /\b(\d+\.\d+(?:\.\d+)?(?:[-.][0-9A-Za-z]+)*)\b/.exec((await ctx.exec(bin, ["--version"])).replace(/\(node:\d+\).*\n?/g, ""))?.[1]; } catch {}
  versions.set(bin, { stamp, v });
  return v;
}

export async function detectBin(ctx: Ctx, id: AgentId, names: string[], configPaths: string[]) {
  const bin = ctx.bins[id] ?? which(ctx, names);
  return { installed: !!bin, bin, version: bin ? await versionOf(ctx, bin) : undefined, configPaths: configPaths.filter(existsSync) };
}

export const mode = (m: PermissionMode, label: string, flags: string[], requiresApproval = false): PermissionModeInfo => ({ mode: m, label, flags, requiresApproval });

export function modeFlags(id: AgentId, modes: PermissionModeInfo[], m: PermissionMode): string[] {
  const info = modes.find((x) => x.mode === m);
  if (!info) throw new HifzError("bad_input", `${id} does not support permission mode "${m}" (supported: ${modes.map((x) => x.mode).join(", ")})`);
  return info.flags;
}

/** Positional prompt that can't be mistaken for a flag. */
export const positional = (prompt: string) => (prompt.startsWith("-") ? ["--", prompt] : [prompt]);

export function spec(req: RunRequest, cmd: string, args: string[], env: Record<string, string>, stdinPrompt?: string): LaunchSpec {
  const e: Record<string, string> = { ...env, HIFZ_AGENT: req.agent };
  if (!e.HIFZ_RUN_PARENT && req.parentRunId) e.HIFZ_RUN_PARENT = req.parentRunId;
  return { cmd, args, env: e, cwd: req.cwd, ...(stdinPrompt !== undefined ? { stdinPrompt } : {}) };
}
