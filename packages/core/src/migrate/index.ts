// One-shot import of the legacy `mem` SQLite memories table into the vault (read-only on the source).
import { Database } from "bun:sqlite";
import { KINDS, STATUSES } from "../types.ts";
import type { Kind, Memory, Status, VaultStore } from "../types.ts";
import { isValidProject, normalizeTime } from "../vault/index.ts";
import { checkSecret } from "../vault/secrets.ts";

export interface MigrateResult { imported: number; skipped: number; errors: string[]; byStatus: Record<string, number> }

interface LegacyRow {
  id: number; project: string | null; area: string | null; kind: string | null; key: string | null; body: string | null;
  tags: string | null; status: string | null; supersedes: number | string | null; created: string | null; updated: string | null; source?: string | null;
}

export function legacyRowToMemory(r: LegacyRow, fallbackTime: string): Memory {
  const id = `m${r.id}`;
  const kind = (r.kind ?? "").trim().toLowerCase();
  if (!KINDS.includes(kind as Kind)) throw new Error(`${id}: unknown kind ${JSON.stringify(r.kind)}`);
  const status = (r.status ?? "active").trim().toLowerCase() || "active";
  if (!STATUSES.includes(status as Status)) throw new Error(`${id}: unknown status ${JSON.stringify(r.status)}`);
  const project = (r.project ?? "").trim() || "*";
  if (!isValidProject(project)) throw new Error(`${id}: project not slug-safe ${JSON.stringify(r.project)}`);
  const body = (r.body ?? "").trim();
  if (!body) throw new Error(`${id}: empty body`);
  const secret = checkSecret(body);
  if (secret) throw new Error(`${id}: refused, looks like a secret (${secret})`);
  const sup = r.supersedes === null || r.supersedes === undefined || r.supersedes === "" ? null : String(r.supersedes).replace(/^m/, "");
  if (sup !== null && !/^\d+$/.test(sup)) throw new Error(`${id}: bad supersedes ${JSON.stringify(r.supersedes)}`);
  const created = normalizeTime(r.created) ?? normalizeTime(r.updated) ?? fallbackTime;
  return {
    id, project, kind: kind as Kind, status: status as Status, body, created,
    area: (r.area ?? "").trim(),
    key: (r.key ?? "").trim(),
    tags: (r.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean),
    supersedes: sup === null ? null : `m${sup}`,
    links: [],
    source: { agent: (r.source ?? "").trim() || "import", via: "import" },
    updated: normalizeTime(r.updated) ?? created,
  };
}

// Idempotent: rows whose id already exists in the vault are skipped. All new files land in ONE `import` commit.
export function migrateLegacy(dbPath: string, vault: VaultStore): MigrateResult {
  const db = new Database(dbPath, { readonly: true });
  const res: MigrateResult = { imported: 0, skipped: 0, errors: [], byStatus: {} };
  try {
    const rows = db.query("SELECT * FROM memories ORDER BY id").all() as LegacyRow[];
    const existing = new Set(vault.all().map((m) => m.id));
    const now = new Date().toISOString().slice(0, 19) + "Z";
    const batch: Memory[] = [];
    for (const r of rows) {
      if (existing.has(`m${r.id}`)) { res.skipped++; continue; }
      try {
        batch.push(legacyRowToMemory(r, now));
      } catch (e) {
        res.skipped++;
        res.errors.push((e as Error).message);
      }
    }
    if (batch.length) vault.save(batch, "import", `hifz: import ${batch.length} memories from legacy mem`);
    res.imported = batch.length;
    for (const m of batch) res.byStatus[m.status] = (res.byStatus[m.status] ?? 0) + 1;
  } finally {
    db.close();
  }
  return res;
}
