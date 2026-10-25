// Test helpers: a fake $HOME copied from fixtures/home, plus SQLite stores (opencode, agy) built with invented content.
import { Database } from "bun:sqlite";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pbEncode, type PbField } from "../src/protobuf.ts";

export const FIXTURES = join(import.meta.dir, "fixtures/home");
export const CWD = "/work/demo";
export const MCP = ["/usr/local/bin/bun", "/opt/hifz/packages/cli/src/main.ts", "mcp"];
export const noExec = () => "";

export function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "hifz-adapters-"));
  cpSync(FIXTURES, home, { recursive: true, verbatimSymlinks: true });
  buildOpencodeDb(home);
  buildAgyDbs(home);
  return home;
}

/** path → content|null for every file under dir (snapshot to prove dry runs touch nothing). */
export function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p); else out.set(p, st.mtimeMs + ":" + readFileSync(p).toString("base64"));
    }
  };
  walk(dir);
  return out;
}

export function buildOpencodeDb(home: string) {
  const dir = join(home, ".local/share/opencode");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "opencode.db"));
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL, title text NOT NULL,
      version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, agent text, model text, cost real DEFAULT 0 NOT NULL);
    CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);`);
  const t0 = Date.parse("2026-10-20T10:00:00Z");
  const model = JSON.stringify({ id: "model-1", providerID: "test" });
  db.query("INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?,0)").run("ses_demo1", "p1", null, "demo", CWD, "Refactor the parser", "1.18.0", t0, t0 + 60e3, "build", model);
  db.query("INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?,0)").run("ses_child", "p1", "ses_demo1", "child", CWD, "subagent", "1.18.0", t0, t0 + 1000, "explore", model);
  db.query("INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?,0)").run("ses_other", "p1", null, "other", "/work/other", "Other work", "1.18.0", t0 - 864e5, t0 - 864e5, "build", model);
  const msg = (id: string, role: string, t: number, extra: object = {}) =>
    db.query("INSERT INTO message VALUES (?,?,?,?,?)").run(id, "ses_demo1", t, t, JSON.stringify({ role, time: { created: t, ...(role === "assistant" ? { completed: t + 5000 } : {}) }, ...(role === "assistant" ? { modelID: "model-1", providerID: "test" } : {}), ...extra }));
  let n = 0;
  const part = (mid: string, t: number, data: object) => db.query("INSERT INTO part VALUES (?,?,?,?,?,?)").run(`prt_${String(++n).padStart(3, "0")}`, mid, "ses_demo1", t, t, JSON.stringify(data));
  msg("msg_u1", "user", t0);
  part("msg_u1", t0, { type: "text", text: "refactor the parser please" });
  part("msg_u1", t0 + 1, { type: "text", text: "<file context>", synthetic: true });
  msg("msg_a1", "assistant", t0 + 1000);
  part("msg_a1", t0 + 1000, { type: "step-start" });
  part("msg_a1", t0 + 1001, { type: "reasoning", text: "thinking", time: { start: t0 + 1001, end: t0 + 1002 } });
  part("msg_a1", t0 + 1100, { type: "tool", callID: "c1", tool: "hifz_hifz_search", state: { status: "completed", input: { q: "parser" }, output: "m3 fact parser is hand written", title: "", metadata: {}, time: { start: t0 + 1100, end: t0 + 1200 } } });
  part("msg_a1", t0 + 1300, { type: "tool", callID: "c2", tool: "hifz_hifz_write", state: { status: "completed", input: { kind: "decision", body: "Parser split in two." }, output: "m8ab saved", title: "", metadata: {}, time: { start: t0 + 1300, end: t0 + 1400 } } });
  part("msg_a1", t0 + 1500, { type: "tool", callID: "c3", tool: "bash", state: { status: "error", input: { command: "bun test" }, error: "1 failing", time: { start: t0 + 1500, end: t0 + 1600 } } });
  part("msg_a1", t0 + 1700, { type: "text", text: "Done: the parser is split.", time: { start: t0 + 1700, end: t0 + 1800 } });
  part("msg_a1", t0 + 1900, { type: "step-finish" });
  db.close();
}

const ts = (ms: number): PbField[] => [[1, Math.floor(ms / 1000)], [2, (ms % 1000) * 1e6]];

/** Antigravity CLI: conversation_summaries.db + conversations/<id>.db with protobuf step payloads (shapes from agy 1.4.x). */
export function buildAgyDbs(home: string) {
  const cli = join(home, ".gemini/antigravity-cli");
  mkdirSync(join(cli, "conversations"), { recursive: true });
  const id = "aaaaaaaa-0000-4000-8000-000000000003";
  const t0 = Date.parse("2026-10-20T10:00:00Z");
  const s = new Database(join(cli, "conversation_summaries.db"));
  s.exec("CREATE TABLE `conversation_summaries` (`conversation_id` text,`title` text NOT NULL DEFAULT \"\",`preview` text NOT NULL DEFAULT \"\",`step_count` integer NOT NULL DEFAULT 0,`last_modified_time` datetime NOT NULL,`workspace_uris` text NOT NULL,`status` text NOT NULL DEFAULT \"\",`parent_conversation_id` text NOT NULL DEFAULT \"\",`last_user_input_time` datetime NOT NULL,`raw_summary` blob, PRIMARY KEY (`conversation_id`))");
  s.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,NULL)").run(id, "Fix flaky test", "Fix flaky test", 4, "2026-10-20 10:05:00.123456+00:00", JSON.stringify(["file:///work/demo"]), "CASCADE_RUN_STATUS_IDLE", "", "2026-10-20 10:00:00.000000+00:00");
  s.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,NULL)").run("bbbbbbbb-0000-4000-8000-000000000004", "", "", 1, "2026-10-20 10:06:00+00:00", JSON.stringify(["file:///work/demo"]), "", id, "0001-01-01 00:00:00+00:00");
  s.close();
  const c = new Database(join(cli, "conversations", `${id}.db`));
  c.exec("CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`metadata` blob,`step_payload` blob, PRIMARY KEY (`idx`))");
  const step = (idx: number, type: number, payload: PbField[]) => c.query("INSERT INTO steps VALUES (?,?,3,NULL,?)").run(idx, type, pbEncode([[1, type], [4, 3], ...payload]));
  step(0, 14, [[5, [[1, ts(t0)], [3, 4]]], [19, [[2, "fix the flaky test"], [3, [[1, "fix the flaky test"]]]]]]);
  step(1, 15, [[5, [[6, ts(t0 + 1000)]]], [20, [[3, "thinking about it"], [7, [[1, "call_1"], [2, "hifz_search"], [3, '{"q":"flaky test"}']]], [7, [[1, "call_2"], [2, "run_command"], [3, '{"CommandLine":"bun test"}']]]]]]);
  step(2, 132, [[5, [[1, ts(t0 + 2000)], [4, [[1, "call_2"], [2, "run_command"], [3, '{"CommandLine":"bun test"}']]]]], [140, [[1, [[1, "CommandLine"], [2, "bun test"]]], [2, [[1, "Command exited with code 0."]]]]]]);
  step(3, 15, [[5, [[6, ts(t0 + 3000)]]], [20, [[1, "The test is stable now."], [3, "verify"]]]]);
  c.close();
}
