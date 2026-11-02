// Daemon-owned SQLite ($home/state.db): runs registry + sessions timeline cache. Not the core index.
import { Database } from "bun:sqlite";
import type { Run, RunStatus, SessionSummary } from "@hifz/core";

export class StateDb {
  readonly db: Database;
  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, status TEXT NOT NULL, created TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(agent TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, started TEXT NOT NULL,
        json TEXT NOT NULL, PRIMARY KEY(agent, id));
      CREATE INDEX IF NOT EXISTS sessions_started ON sessions(started);`);
  }

  saveRun(r: Run) {
    this.db.run("INSERT OR REPLACE INTO runs(id,status,created,json) VALUES(?,?,?,?)", [r.id, r.status, r.created, JSON.stringify(r)]);
  }
  getRun(id: string): Run | null {
    const r = this.db.query("SELECT json FROM runs WHERE id=?").get(id) as { json: string } | null;
    return r ? JSON.parse(r.json) : null;
  }
  listRuns(status?: RunStatus, limit = 200): Run[] {
    const rows = (status
      ? this.db.query("SELECT json FROM runs WHERE status=? ORDER BY created DESC, id DESC LIMIT ?").all(status, limit)
      : this.db.query("SELECT json FROM runs ORDER BY created DESC, id DESC LIMIT ?").all(limit)) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json));
  }

  upsertSessions(list: SessionSummary[]) {
    const ins = this.db.prepare("INSERT OR REPLACE INTO sessions(agent,id,project,started,json) VALUES(?,?,?,?,?)");
    this.db.transaction(() => { for (const s of list) ins.run(s.agent, s.id, s.scope?.project ?? "", s.started ?? "", JSON.stringify(s)); })();
  }
  session(agent: string, id: string): SessionSummary | null {
    const r = this.db.query("SELECT json FROM sessions WHERE agent=? AND id=?").get(agent, id) as { json: string } | null;
    return r ? JSON.parse(r.json) : null;
  }
  sessions(f: { project?: string; agent?: string; since?: string; limit?: number }): SessionSummary[] {
    const where: string[] = [], args: (string | number)[] = [];
    if (f.project) { where.push("project=?"); args.push(f.project); }
    if (f.agent) { where.push("agent=?"); args.push(f.agent); }
    if (f.since) { where.push("started>=?"); args.push(f.since); }
    args.push(Math.min(f.limit ?? 100, 1000));
    const rows = this.db.query(`SELECT json FROM sessions${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY started DESC LIMIT ?`)
      .all(...args) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json));
  }

  close() { this.db.close(); }
}
