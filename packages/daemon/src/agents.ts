// Live agent view: process scan + adapters' matchProcess/liveInfo, cached detect()/wiring(); sessions timeline cache.
import type { AgentAdapter, AgentInfo, LiveSession, ProcInfo, Run, Scope, WiringStatus } from "@hifz/core";
import type { StateDb } from "./state.ts";

type Meta = { at: number; installed: boolean; bin?: string; version?: string; wiring: WiringStatus };
const VOLATILE = new Set(["cpu", "rss", "startedAgo", "etime"]);

export interface AgentDeps {
  adapters: AgentAdapter[];
  scanProcesses: () => ProcInfo[] | Promise<ProcInfo[]>;
  scopeOf: (cwd: string) => Scope;
  runningRuns: () => Run[];
  onProcs?: (pids: Set<number>) => void;
  resolveCwds: (pids: number[]) => Map<number, string> | Promise<Map<number, string>>; // for matched procs the scanner gave no cwd
  wiringTtlMs: number;
  enrich?: (agents: AgentInfo[]) => void; // sync, before the scan is published (session monitor state)
}

export class AgentWatcher {
  agents: AgentInfo[] = [];
  private sig = "";
  private meta = new Map<string, Meta>();
  private inflight: Promise<boolean> | null = null;
  constructor(private d: AgentDeps) {}

  // resolves true when the agent list changed (ignoring cpu/rss/elapsed churn)
  poll(force = false): Promise<boolean> {
    return (this.inflight ??= this.scan(force).finally(() => { this.inflight = null; }));
  }

  private async metaOf(a: AgentAdapter, force: boolean): Promise<Meta> {
    const m = this.meta.get(a.id);
    if (m && !force && Date.now() - m.at < this.d.wiringTtlMs) return m;
    const [det, wiring] = await Promise.all([
      a.detect().catch(() => ({ installed: false } as { installed: boolean; bin?: string; version?: string })),
      a.wiring().catch((e: any) => ({ mcp: false, rules: false, hooks: null, details: [`wiring check failed: ${e?.message ?? e}`] })),
    ]);
    const next: Meta = { at: Date.now(), installed: det.installed, bin: det.bin, version: det.version, wiring };
    this.meta.set(a.id, next);
    return next;
  }

  private async scan(force: boolean): Promise<boolean> {
    let procs: ProcInfo[] = [];
    try { procs = await this.d.scanProcesses(); } catch {}
    this.d.onProcs?.(new Set(procs.map((p) => p.pid)));
    const kids = new Map<number, ProcInfo[]>();
    for (const p of procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)!).push(p);
    const desc = (pid: number, depth = 0): ProcInfo[] => depth > 4 ? [] : (kids.get(pid) ?? []).flatMap((k) => [k, ...desc(k.pid, depth + 1)]);
    const runByPid = new Map<number, string>();
    for (const r of this.d.runningRuns()) if (r.pid) runByPid.set(r.pid, r.id);

    const matchedBy = this.d.adapters.map((a) => procs.filter((p) => { try { return a.matchProcess(p); } catch { return false; } }));
    const missing = [...new Set(matchedBy.flat().filter((p) => !p.cwd).map((p) => p.pid))];
    let cwds = new Map<number, string>();
    if (missing.length) { try { cwds = await this.d.resolveCwds(missing); } catch {} }

    const agents = await Promise.all(this.d.adapters.map(async (a, i): Promise<AgentInfo> => {
      const m = await this.metaOf(a, force);
      const live = await Promise.all(matchedBy[i].map(async (p): Promise<LiveSession> => {
        const cwd = p.cwd ?? cwds.get(p.pid) ?? "";
        const extra = await a.liveInfo(p, cwd).catch(() => ({}));
        const runId = runByPid.get(p.pid) ?? runByPid.get(p.ppid);
        return { agent: a.id, pid: p.pid, cwd, scope: this.d.scopeOf(cwd), children: desc(p.pid), cpu: p.cpu, rss: p.rss,
          startedAgo: p.etime, ...extra, ...(runId ? { runId } : {}) };
      }));
      return { id: a.id, label: a.label, installed: m.installed, ...(m.bin ? { bin: m.bin } : {}), ...(m.version ? { version: m.version } : {}),
        wiring: m.wiring, live, permissionModes: a.permissionModes };
    }));
    const sig = JSON.stringify(agents, (k, v) => (VOLATILE.has(k) ? undefined : v));
    const changed = sig !== this.sig;
    this.sig = sig;
    this.d.enrich?.(agents);
    this.agents = agents;
    return changed;
  }
}

export class SessionCache {
  private inflight: Promise<void> | null = null;
  lastRefresh = 0;
  constructor(private adapters: AgentAdapter[], private state: StateDb) {}
  refresh(): Promise<void> {
    return (this.inflight ??= (async () => {
      for (const a of this.adapters) {
        try { this.state.upsertSessions(await a.sessions({ limit: 200 })); } catch {}
      }
      this.lastRefresh = Date.now();
    })().finally(() => { this.inflight = null; }));
  }
}
