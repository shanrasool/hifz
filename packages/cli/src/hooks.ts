// Claude Code hooks (SessionStart / Stop), ported from legacy hookStart/hookStop. Never fail the agent: errors are swallowed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import type { Backend } from "@hifz/mcp";

export const NUDGE = "hifz: files edited since last hifz_write. If anything durable came out of this work (status change, decision, todo, gotcha), " +
  "log it with hifz_write (status supersedes by key). If nothing worth keeping, just stop.";

const EDIT_RX = /"name":"(Edit|Write|MultiEdit|NotebookEdit)"/;
const MEM_WRITE_RX = /"name":"mcp__(mem|hifz)__(mem|hifz)_(write|close)"|(mem|hifz)(\.ts)? (write|close|import) /;

const parse = (s: string): any => { try { return JSON.parse(s); } catch { return {}; } };

// SessionStart: reindex the project, print the brief (stdout is injected into context). Silent outside projects.
export async function hookStart(stdin: string, cwd: string, backend: () => Promise<Backend>): Promise<string> {
  const inp = parse(stdin);
  const dir = inp.cwd || cwd;
  try {
    const b = await backend();
    const scope = await b.scope(dir);
    if (!scope.project) return "";
    try { await b.reindex({ project: scope.project }); } catch {}
    return (await b.brief({ cwd: dir })).text + "\n";
  } catch { return ""; }
}

// Stop: queue auto-capture of the session, then nudge once per edit burst if files changed since the last memory write.
export async function hookStop(stdin: string, cwd: string, home: string, backend: () => Promise<Backend>): Promise<string> {
  const inp = parse(stdin);
  if (inp.stop_hook_active) return "";
  const dir = inp.cwd || cwd, tp: string | undefined = inp.transcript_path;
  if (!tp || !existsSync(tp)) return "";
  let b: Backend;
  try { b = await backend(); } catch { return ""; }
  if (b.client && inp.session_id) {
    try { await b.client.capture({ agent: "claude", sessionId: String(inp.session_id), transcriptPath: tp, cwd: dir }); } catch {}
  }
  try { if (!(await b.scope(dir)).project) return ""; } catch { return ""; }

  const lines = readFileSync(tp, "utf8").split("\n");
  let lastEdit = -1, lastWrite = -1;
  lines.forEach((l, i) => {
    if (!l.includes('"tool_use"')) return;
    if (EDIT_RX.test(l)) lastEdit = i;
    if (MEM_WRITE_RX.test(l)) lastWrite = i;
  });
  const stateDir = join(home, "state");
  const sf = join(stateDir, `nudge-${String(inp.session_id || "x").replace(/[^\w.-]/g, "_")}`);
  const lastNudge = existsSync(sf) ? parseInt(readFileSync(sf, "utf8")) : -1;
  if (lastEdit <= Math.max(lastWrite, lastNudge)) return "";
  try { mkdirSync(stateDir, { recursive: true }); writeFileSync(sf, String(lines.length)); } catch {}
  return JSON.stringify({ decision: "block", reason: NUDGE });
}
