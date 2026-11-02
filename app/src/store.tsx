import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Api } from "./api/client";
import type { AgentInfo, Alert, Health, HifzEvent, InboxItem, Memory, Project, RunWithLaunch, SessionSummary } from "./types";

export interface Toast { id: number; text: string; err?: boolean }

export interface Store {
  api: Api;
  connected: boolean;
  health: Health | null;
  memories: Memory[]; // active only
  projects: Project[];
  agents: AgentInfo[];
  runs: RunWithLaunch[];
  sessions: SessionSummary[];
  inbox: InboxItem[];
  alerts: Alert[]; // self-improvement: stuck / looping / corrected live agents
  cpu: Record<number, number[]>; // pid → recent cpu samples (sparkline)
  index: { phase: string; done: number; total: number } | null;
  toasts: Toast[];
  refresh(): Promise<void>;
  toast(text: string, err?: boolean): void;
  fail(e: unknown): void;
  onRunOutput(runId: string, cb: (text: string, offset: number) => void): () => void;
}

const Ctx = createContext<Store | null>(null);
export const useStore = () => {
  const s = useContext(Ctx);
  if (!s) throw new Error("StoreProvider missing");
  return s;
};

const startOfDay = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };

export function StoreProvider({ api, children }: { api: Api; children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [runs, setRuns] = useState<RunWithLaunch[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [cpu, setCpu] = useState<Record<number, number[]>>({});
  const [index, setIndex] = useState<Store["index"]>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const outSubs = useRef(new Map<string, Set<(t: string, o: number) => void>>());
  const lastAgentEvent = useRef(0);

  const toast = useCallback((text: string, err = false) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, text, err }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), err ? 6000 : 3000);
  }, []);
  const fail = useCallback((e: unknown) => toast(e instanceof Error ? e.message : String(e), true), [toast]);

  const takeAgents = useCallback((list: AgentInfo[]) => {
    setAgents(list);
    setCpu((prev) => {
      const next: Record<number, number[]> = {};
      for (const a of list) for (const l of a.live) next[l.pid] = [...(prev[l.pid] ?? []), l.cpu].slice(-24);
      return next;
    });
  }, []);

  const loadSessions = useCallback(
    () => api.sessions({ since: new Date(Math.min(startOfDay().getTime(), Date.now() - 10 * 3600_000)).toISOString(), limit: 200 }).then(setSessions),
    [api],
  );

  const refresh = useCallback(async () => {
    const results = await Promise.allSettled([
      api.health().then(setHealth),
      api.memories({ status: "active", limit: 5000 }).then(setMemories),
      api.projects().then(setProjects),
      api.agents().then(takeAgents),
      api.runs().then(setRuns),
      loadSessions(),
      api.inbox().then(setInbox),
      api.alerts().then(setAlerts, () => setAlerts([])), // older daemons have no monitor: no alerts, no error
    ]);
    const bad = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad) fail(bad.reason);
  }, [api, takeAgents, loadSessions, fail]);

  useEffect(() => {
    void refresh();
    const onEvent = (e: HifzEvent) => {
      switch (e.type) {
        case "memory.written":
          setMemories((ms) => [...ms.filter((m) => m.id !== e.memory.id && m.id !== e.superseded), e.memory]);
          setHealth((h) => (h ? { ...h, counts: { ...h.counts, memories: h.counts.memories + (e.superseded ? 0 : 1) } } : h));
          break;
        case "memory.closed":
          setMemories((ms) => (e.memory.status === "active" ? ms.map((m) => (m.id === e.memory.id ? e.memory : m)) : ms.filter((m) => m.id !== e.memory.id)));
          if (e.memory.status !== "active") setHealth((h) => (h ? { ...h, counts: { ...h.counts, memories: h.counts.memories - 1 } } : h));
          break;
        case "index.progress":
          setIndex(e.done >= e.total ? null : { phase: e.phase, done: e.done, total: e.total });
          break;
        case "agent.updated":
          lastAgentEvent.current = Date.now();
          takeAgents(e.agents);
          break;
        case "run.created":
        case "run.updated":
          setRuns((rs) => [...rs.filter((r) => r.id !== e.run.id), e.run]);
          break;
        case "run.output":
          outSubs.current.get(e.runId)?.forEach((cb) => cb(e.text, e.offset));
          break;
        case "inbox.added":
          setInbox((xs) => [...xs, ...e.items.filter((i) => !xs.some((x) => x.id === i.id))]);
          break;
        case "inbox.resolved":
          setInbox((xs) => xs.filter((x) => x.id !== e.id));
          break;
        case "alert.raised":
          setAlerts((xs) => [e.alert, ...xs.filter((x) => x.id !== e.alert.id)]);
          break;
        case "alert.cleared":
          setAlerts((xs) => xs.filter((x) => x.id !== e.id));
          break;
      }
    };
    const unsub = api.subscribe(onEvent, setConnected);
    // Fallback polling: keeps sparklines + timeline moving if the event stream is quiet.
    const poll = setInterval(() => {
      if (Date.now() - lastAgentEvent.current > 5000) api.agents().then(takeAgents).catch(() => {});
    }, 5000);
    const slow = setInterval(() => { loadSessions().catch(() => {}); api.health().then(setHealth).catch(() => {}); }, 60_000);
    return () => { unsub(); clearInterval(poll); clearInterval(slow); };
  }, [api, refresh, takeAgents, loadSessions]);

  const onRunOutput = useCallback((runId: string, cb: (t: string, o: number) => void) => {
    const m = outSubs.current;
    if (!m.has(runId)) m.set(runId, new Set());
    m.get(runId)!.add(cb);
    return () => { m.get(runId)?.delete(cb); };
  }, []);

  const value = useMemo<Store>(
    () => ({ api, connected, health, memories, projects, agents, runs, sessions, inbox, alerts, cpu, index, toasts, refresh, toast, fail, onRunOutput }),
    [api, connected, health, memories, projects, agents, runs, sessions, inbox, alerts, cpu, index, toasts, refresh, toast, fail, onRunOutput],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const writesToday = (ms: Memory[]) => {
  const t0 = startOfDay().toISOString();
  return ms.filter((m) => m.created >= t0).length;
};
