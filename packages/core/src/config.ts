import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { HifzError, type HifzConfig, type ProviderConfig } from "./types.ts";
import { expandHome } from "./util.ts";

// ported from legacy SKIP_DIRS
export const DEFAULT_SKIP_DIRS = [
  "node_modules", ".git", "Library", "worktrees", ".pytest_cache", "dist", "build", ".next", ".expo",
  "Temp", "Logs", ".agents", "target", ".venv", "venv", "__pycache__", "Pods", "__MACOSX", ".turbo",
  ".cache", "coverage", "PackageCache", ".gradle", "DerivedData", "obj",
];

export const DEFAULT_DOC_GLOBS = ["**/*.md", "**/*.mdx"];

export function defaultConfig(home: string): HifzConfig {
  return {
    home,
    discovery: { auto: true, roots: [], markers: [".git"] },
    projects: {},
    skipDirs: [...DEFAULT_SKIP_DIRS],
    daemon: { port: 4848 },
    models: {
      // "auto" = the first installed agent CLI (claude, opencode); model "" = that provider's default
      search: { provider: "auto", model: "" },
      capture: { provider: "auto", model: "" },
      embed: { provider: "builtin", model: "minishlab/potion-retrieval-32M" }, // built-in Model2Vec, ~130 MB on first run; provider "" = keyword only
    },
    providers: [
      { id: "claude", kind: "claude", label: "Claude" },
      { id: "opencode", kind: "opencode", label: "opencode" },
      { id: "ollama", kind: "openai-compatible", label: "Ollama", baseURL: "http://127.0.0.1:11434/v1" },
    ],
    delegation: { maxDepth: 2, defaultMode: "default", autoRequiresApproval: true, allow: [] },
    capture: { enabled: true, minChars: 400 },
  };
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

// objects merge recursively, arrays and scalars replace
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? deepMerge(out[k], v) : v;
  return out as T;
}

// providers merge by id: same id overrides fields, new ids are appended
function mergeProviders(base: ProviderConfig[], over: unknown): ProviderConfig[] {
  if (!Array.isArray(over)) return base;
  const out = base.map((p) => ({ ...p }));
  for (const p of over) {
    if (!isObj(p) || typeof p.id !== "string") throw new HifzError("bad_input", "config: every [[providers]] entry needs an id");
    const i = out.findIndex((x) => x.id === p.id);
    if (i >= 0) out[i] = { ...out[i], ...p } as ProviderConfig;
    else out.push(p as ProviderConfig);
  }
  return out;
}

export function resolveHome(home?: string): string {
  return expandHome(home ?? process.env.HIFZ_HOME ?? "~/.hifz");
}

export function loadConfig(home?: string): HifzConfig {
  const h = resolveHome(home);
  const file = join(h, "config.toml");
  let user: Record<string, any> = {};
  if (existsSync(file)) {
    try { user = Bun.TOML.parse(readFileSync(file, "utf8")) as Record<string, any>; }
    catch (e: any) { throw new HifzError("bad_input", `config: cannot parse ${file}: ${e.message}`); }
  }
  const { providers, home: _ignored, ...rest } = user;
  const cfg = deepMerge(defaultConfig(h), rest);
  cfg.home = h;
  cfg.providers = mergeProviders(cfg.providers, providers);
  cfg.discovery.roots = cfg.discovery.roots.map(expandHome);
  for (const p of Object.values(cfg.projects)) {
    if (typeof p?.path !== "string") throw new HifzError("bad_input", "config: every [projects.<name>] needs a path");
    p.path = expandHome(p.path);
  }
  for (const p of cfg.providers) if (p.bin) p.bin = expandHome(p.bin);
  if (!Number.isInteger(cfg.daemon.port) || cfg.daemon.port < 1 || cfg.daemon.port > 65535)
    throw new HifzError("bad_input", `config: daemon.port must be 1-65535`);
  return cfg;
}
