import { join } from "path";
import type { HifzConfig } from "./types.ts";
import { createCore, type Core } from "./core.ts";
import { loadConfig } from "./config.ts";
import { createVault } from "./vault/index.ts";
import { checkSecret } from "./vault/secrets.ts";
import { createInbox } from "./inbox/index.ts";

export * from "./types.ts";
export { createCore, type Core, type CoreDeps } from "./core.ts";
export { loadConfig, defaultConfig, resolveHome, DEFAULT_SKIP_DIRS } from "./config.ts";
export { chunkMd } from "./indexer.ts";
export { clip, slugName, slugKey } from "./util.ts";
export { createVault, parseMemoryFile, serializeMemory, projectFolder, isValidId, isValidProject, normalizeTime, ID_RE } from "./vault/index.ts";
export { checkSecret, redact } from "./vault/secrets.ts";
export { createInbox } from "./inbox/index.ts";
export { migrateLegacy, type MigrateResult } from "./migrate/index.ts";
export * as platform from "./platform.ts";
export { IS_WIN, IS_MAC, homeDir, isPathLike, findBin, searchDirs, joinPath, runnable, runCapture, normalizeCmdline, listProcesses, processCwds } from "./platform.ts";

// Production wiring: config from $HIFZ_HOME (or `home`), vault + inbox under it.
export function openCore(opts: { home?: string; config?: Partial<HifzConfig> } = {}): Core {
  const config = { ...loadConfig(opts.home), ...opts.config } as HifzConfig;
  return createCore({
    config,
    vault: createVault(join(config.home, "vault")),
    inbox: createInbox(join(config.home, "inbox")),
    checkSecret,
  });
}
