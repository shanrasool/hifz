import type { Database } from "bun:sqlite";
import type { Scope } from "./types.ts";
import { clip } from "./util.ts";

// ported from legacy brief(); ids are no longer ordered, so "newest" = created/updated DESC
export function brief(db: Database, here: Scope): string {
  const p = here.project;
  const pick = (sql: string, ...args: any[]) => db.query(sql).all(...args) as any[];
  const L = (r: any, n = 150) => `${r.id} ${clip(r.body, n)}`;
  const out: string[] = [];
  out.push(`HIFZ ${p || "(no project)"}${here.area ? "/" + here.area : ""} — search before reading md: hifz_search; log via hifz_write.`);
  const prefs = pick(`SELECT * FROM memories WHERE project='*' AND kind IN ('preference','feedback') AND status='active' AND coalesce(tags,'') NOT LIKE '%"lesson"%' ORDER BY created DESC, length(id) DESC, id DESC LIMIT 4`);
  if (prefs.length) out.push("prefs: " + prefs.map((r) => clip(r.body, 60)).join(" | "));
  // self-improvement: mistakes agents made before (feedback tagged "lesson"), this project first, then global
  const lessons = pick(`SELECT * FROM memories WHERE kind='feedback' AND status='active' AND tags LIKE '%"lesson"%' AND project IN (?, '*')
    ORDER BY (project=?) DESC, updated DESC, length(id) DESC, id DESC LIMIT 5`, p || "*", p || "*");
  if (lessons.length) out.push("lessons (mistakes not to repeat):\n" + lessons.map((r) => "- " + L(r, 140)).join("\n"));
  if (p && p !== "*") {
    // area session: only this area + project-wide rows; project-root session: everything
    const af = here.area ? " AND (area=? OR area='')" : "";
    const aa = here.area ? [here.area] : [];
    const ord = "ORDER BY (area=?) DESC, updated DESC, length(id) DESC, id DESC";
    const q = (kind: string, n: number) => pick(`SELECT * FROM memories WHERE project=? AND kind='${kind}' AND status='active'${af} ${ord} LIMIT ${n}`, p, ...aa, here.area);
    const st = q("status", 2);
    if (st.length) out.push("status:\n" + st.map((r) => "- " + (r.area ? `[${r.area}] ` : "") + L(r, 180)).join("\n"));
    const dec = q("decision", 4);
    if (dec.length) out.push("decisions:\n" + dec.map((r) => "- " + L(r, 100)).join("\n"));
    const todo = q("todo", 4);
    if (todo.length) out.push("todo:\n" + todo.map((r) => "- " + L(r, 90)).join("\n"));
    out.push("(more: hifz_search / hifz_brief; hifz_get <id> for full text)");
  }
  return out.join("\n");
}
