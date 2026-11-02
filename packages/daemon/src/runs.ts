// Runs registry: delegation policy (depth, approval, allow rules), headless spawning, interactive attach.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import type { Subprocess } from "bun";
import { isAbsolute } from "path";
import { HifzError, runnable } from "@hifz/core";
import type { AgentAdapter, AgentId, HifzConfig, HifzEvent, LaunchSpec, PermissionMode, Run, RunRequest, RunStatus, Scope } from "@hifz/core";
import type { StateDb } from "./state.ts";
import { now, rid } from "./util.ts";

const MODES: PermissionMode[] = ["default", "plan", "accept-edits", "auto"];
const TERMINAL: RunStatus[] = ["denied", "exited", "failed", "stopped"];
const MAX_OUTPUT_READ = 1 << 20;

interface Live { proc: Subprocess<any, "pipe", "pipe">; offset: number; stopping: boolean; done: Promise<void> }

export interface RunDeps {
  home: string;
  config: () => HifzConfig;
  state: StateDb;
  adapters: Map<string, AgentAdapter>;
  scopeOf: (cwd: string) => Scope;
  emit: (e: HifzEvent) => void;
}

export class RunManager {
  private live = new Map<string, Live>();
  constructor(private d: RunDeps) {
    mkdirSync(join(d.home, "runs"), { recursive: true });
    // headless runs of a previous daemon lost their pipes; mark them failed
    for (const r of [...d.state.listRuns("running", 1000), ...d.state.listRuns("starting", 1000)])
      if (r.req.headless) d.state.saveRun({ ...r, status: "failed", ended: r.ended ?? now() });
  }

  get(id: string): Run {
    const r = this.d.state.getRun(id);
    if (!r) throw new HifzError("not_found", `run ${id} not found`);
    return r;
  }
  list(status?: RunStatus) { return this.d.state.listRuns(status); }

  // body = RunRequest (partially defaulted) + optional `requesterCwd` for sameProject allow rules
  async create(body: any): Promise<Run> {
    const cfg = this.d.config().delegation;
    const agent = String(body?.agent ?? "");
    const adapter = this.d.adapters.get(agent);
    if (!adapter) throw new HifzError("bad_input", `unknown agent '${agent}'; have ${[...this.d.adapters.keys()].join("|") || "none"}`);
    if (typeof body.prompt !== "string") throw new HifzError("bad_input", "prompt (string) required");
    if (typeof body.cwd !== "string" || !isAbsolute(body.cwd) || !existsSync(body.cwd)) throw new HifzError("bad_input", "cwd must be an existing absolute path");
    const mode: PermissionMode = body.mode ?? cfg.defaultMode;
    if (!MODES.includes(mode)) throw new HifzError("bad_input", `mode: ${MODES.join("|")}`);
    const modeInfo = adapter.permissionModes.find((m) => m.mode === mode);
    if (adapter.permissionModes.length && !modeInfo) throw new HifzError("bad_input", `${agent} has no mode '${mode}'`);
    const req: RunRequest = {
      agent: agent as AgentId, prompt: body.prompt, cwd: body.cwd, mode, headless: body.headless ?? true,
      requestedBy: String(body.requestedBy || "unknown"),
      ...(body.model ? { model: String(body.model) } : {}),
      ...(body.parentRunId ? { parentRunId: String(body.parentRunId) } : {}),
    };
    const parent = req.parentRunId ? this.d.state.getRun(req.parentRunId) : null;
    if (req.parentRunId && !parent) throw new HifzError("bad_input", `unknown parent run ${req.parentRunId}`);
    const depth = parent ? parent.depth + 1 : 0;
    if (depth > cfg.maxDepth) throw new HifzError("denied", `delegation depth ${depth} exceeds maxDepth ${cfg.maxDepth}`);

    const id = rid("r");
    const run: Run = { id, req, status: "pending_approval", depth, created: now(), outputPath: join(this.d.home, "runs", `${id}.log`) };
    writeFileSync(run.outputPath, "");
    const needsApproval = !!modeInfo?.requiresApproval || (mode === "auto" && cfg.autoRequiresApproval !== false);
    // requestedBy is self-reported (any local client can claim "ui"), so it never approves; the app calls /approve after the user confirms
    if (needsApproval) {
      const rule = this.matchRule(req, parent, typeof body.requesterCwd === "string" ? body.requesterCwd : undefined);
      if (rule) run.approval = { by: "policy", at: now(), rule };
    }
    this.d.state.saveRun(run);
    this.d.emit({ type: "run.created", run });
    return !needsApproval || run.approval ? this.start(run) : run;
  }

  private matchRule(req: RunRequest, parent: Run | null, requesterCwd?: string): string | undefined {
    const allow = this.d.config().delegation.allow ?? [];
    for (const r of allow) {
      if (r.from !== "*" && r.from !== req.requestedBy) continue;
      if (r.to !== "*" && r.to !== req.agent) continue;
      if (r.mode !== req.mode) continue;
      if (r.sameProject) {
        const fromCwd = parent?.req.cwd ?? requesterCwd;
        const a = fromCwd ? this.d.scopeOf(fromCwd).project : "", b = this.d.scopeOf(req.cwd).project;
        if (!a || a !== b) continue;
      }
      return `${r.from}->${r.to}:${r.mode}${r.sameProject ? ":sameProject" : ""}`;
    }
  }

  approve(id: string): Promise<Run> | Run {
    const r = this.get(id);
    if (r.status !== "pending_approval") throw new HifzError("conflict", `run ${id} is ${r.status}`);
    r.approval = { by: "user", at: now() };
    return this.start(r);
  }
  deny(id: string): Run {
    const r = this.get(id);
    if (r.status !== "pending_approval") throw new HifzError("conflict", `run ${id} is ${r.status}`);
    return this.update(r, { status: "denied", ended: now() });
  }
  async stop(id: string): Promise<Run> {
    const r = this.get(id);
    if (TERMINAL.includes(r.status)) throw new HifzError("conflict", `run ${id} already ${r.status}`);
    const l = this.live.get(id);
    if (l) { await this.kill(l); return this.get(id); }
    // pending, or interactive: the app owns the terminal and closes it on run.updated
    return this.update(r, { status: "stopped", ended: now() });
  }

  attach(id: string, b: { terminalId?: string; pid?: number }): Run {
    const r = this.get(id);
    if (r.req.headless) throw new HifzError("bad_input", "headless runs can't be attached");
    if (r.status !== "starting" && r.status !== "running") throw new HifzError("conflict", `run ${id} is ${r.status}`);
    if (!b?.terminalId || typeof b.pid !== "number") throw new HifzError("bad_input", "{terminalId, pid} required");
    return this.update(r, { status: "running", terminalId: String(b.terminalId), pid: b.pid, started: r.started ?? now() });
  }

  launchSpec(id: string): LaunchSpec {
    const r = this.get(id);
    if (r.status !== "starting" && r.status !== "running") throw new HifzError("conflict", `run ${id} is ${r.status}`);
    return this.spec(r);
  }

  output(id: string, since = 0): { text: string; offset: number; done: boolean } {
    const r = this.get(id);
    let size = 0;
    try { size = statSync(r.outputPath).size; } catch {}
    const from = Math.max(0, Math.min(since, size)), n = Math.min(size - from, MAX_OUTPUT_READ);
    let text = "";
    if (n > 0) {
      const fd = openSync(r.outputPath, "r"), buf = Buffer.alloc(n);
      try { readSync(fd, buf, 0, n, from); } finally { closeSync(fd); }
      text = buf.toString("utf8");
    }
    return { text, offset: from + n, done: TERMINAL.includes(r.status) && !this.live.has(id) && from + n >= size };
  }

  // interactive runs whose attached pid vanished from the process table have exited
  reapInteractive(pids: Set<number>) {
    if (!pids.size) return;
    for (const r of this.d.state.listRuns("running", 1000))
      if (!r.req.headless && r.pid && !pids.has(r.pid)) this.update(r, { status: "exited", ended: now() });
  }
  livePid(pid: number): string | undefined {
    for (const [id, l] of this.live) if (l.proc.pid === pid) return id;
  }

  async stopAll() { await Promise.all([...this.live.values()].map((l) => this.kill(l))); }

  private spec(r: Run): LaunchSpec {
    const env = { HIFZ_RUN_PARENT: r.id, HIFZ_AGENT: r.req.agent, HIFZ_HOME: this.d.home };
    const s = this.d.adapters.get(r.req.agent)!.launch(r.req, env);
    return { ...s, env: { ...s.env, ...env } };
  }

  private update(r: Run, patch: Partial<Run>): Run {
    const next = { ...r, ...patch };
    this.d.state.saveRun(next);
    this.d.emit({ type: "run.updated", run: next });
    return next;
  }

  private start(r: Run): Run {
    if (!r.req.headless) return this.update(r, { status: "starting" });
    let spec: LaunchSpec, proc: Subprocess<any, "pipe", "pipe">;
    try {
      spec = this.spec(r);
      proc = Bun.spawn(runnable([spec.cmd, ...spec.args]), {
        cwd: spec.cwd || r.req.cwd, env: { ...process.env, ...spec.env } as Record<string, string>,
        stdin: spec.stdinPrompt != null ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true,
      } as any) as Subprocess<any, "pipe", "pipe">;
    } catch (e: any) {
      appendFileSync(r.outputPath, `hifz: launch failed: ${e?.message ?? e}\n`);
      return this.update(r, { status: "failed", ended: now() });
    }
    if (spec.stdinPrompt != null) {
      const sin = proc.stdin as any;
      sin.write(spec.stdinPrompt); sin.end();
    }
    const run = this.update(r, { status: "running", pid: proc.pid, started: now() });
    const l: Live = { proc, offset: 0, stopping: false, done: Promise.resolve() };
    const pump = async (s: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder();
      for await (const chunk of s as unknown as AsyncIterable<Uint8Array>) {
        appendFileSync(r.outputPath, chunk);
        l.offset += chunk.byteLength;
        this.d.emit({ type: "run.output", runId: r.id, text: dec.decode(chunk, { stream: true }), offset: l.offset });
      }
    };
    l.done = (async () => {
      const [code] = await Promise.all([proc.exited, pump(proc.stdout).catch(() => {}), pump(proc.stderr).catch(() => {})]);
      this.live.delete(r.id);
      const status: RunStatus = l.stopping ? "stopped" : code === 0 ? "exited" : "failed";
      this.update(this.get(r.id), { status, exitCode: code ?? undefined, ended: now() });
    })();
    this.live.set(r.id, l);
    return run;
  }

  private async kill(l: Live) {
    l.stopping = true;
    try { l.proc.kill("SIGTERM"); } catch {}
    const t = setTimeout(() => { try { l.proc.kill("SIGKILL"); } catch {} }, 3000);
    await l.done;
    clearTimeout(t);
  }
}
