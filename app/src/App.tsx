import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentId, AgentInfo, Alert, InboxItem, LiveSession, Memory, MemoryWithChain, PermissionMode, RunWithLaunch } from "./types";
import { LESSON_TAG } from "./types";
import { inTauri, ptyKill, ptySpawn, ptyWrite } from "./api/tauri";
import { useKeys } from "./keys";
import { useStore, writesToday } from "./store";
import { C, fmt } from "./ui";
import { AgentCards, LaunchCard, buildCards, liveState, liveWhere, type CardModel, type LaunchState } from "./components/AgentCards";
import { Graph } from "./components/Graph";
import { Inbox } from "./components/Inbox";
import { Lessons, type LessonActs } from "./components/Lessons";
import { Sidebar, type View } from "./components/Sidebar";
import type { SessionActs, WatchTarget } from "./components/SessionView";
import { MemoryCard } from "./components/MemoryCard";
import { MemoryEditor, PickerModal, PromptModal, type EditorSpec } from "./components/MemoryEditor";
import { Overlay, type PaletteAction } from "./components/Overlay";
import { RADAR_RESET, Radar, layout, stepOrder, type RadarView } from "./components/Radar";
import { Settings } from "./components/Settings";
import { ShortcutSheet } from "./components/ShortcutSheet";
import { TerminalPanel, terminals, type TermTab } from "./components/Terminals";
import { Timeline } from "./components/Timeline";

const VIEW_TITLE: Record<View, string> = { mission: "Mission control", inbox: "Inbox", graph: "Graph", lessons: "Lessons", settings: "Settings" };
const SIDEBAR_KEY = "hifz.sidebar.collapsed";
type Modal =
  | { type: "overlay"; mode: "palette" | "ask"; initial: string }
  | { type: "editor"; spec: EditorSpec }
  | { type: "sheet" }
  | { type: "link"; id: string }
  | { type: "project" }
  | null;

const RESUME: Partial<Record<AgentId, (id: string) => string[]>> = { claude: (id) => ["--resume", id], codex: (id) => ["resume", id] };
const SHELL = "/bin/zsh";

/** Fallback when there is no daemon run (mock mode): adapter flags from /v1/agents + the prompt. */
function buildLaunch(a: AgentInfo | undefined, agent: AgentId, mode: PermissionMode, prompt: string, model?: string) {
  const cmd = a?.bin ?? (agent === "cursor" ? "cursor-agent" : agent);
  const flags = a?.permissionModes.find((m) => m.mode === mode)?.flags ?? [];
  const args = [...flags, ...(model ? ["--model", model] : [])];
  if (prompt) args.push(...(agent === "gemini" ? ["-i", prompt] : agent === "opencode" ? ["--prompt", prompt] : [prompt]));
  return { cmd, args };
}

export function App({ onReconnect }: { onReconnect: () => void }) {
  const store = useStore();
  const { api, memories, projects, agents, runs, sessions, inbox, alerts, health, cpu, toast, fail } = store;

  const [view, setView] = useState<View>("mission");
  const [focus, setFocus] = useState<"radar" | "agents" | "timeline">("radar");
  const [project, setProject] = useState("");
  const [big, setBig] = useState(false);
  const [radar, setRadar] = useState<RadarView>(RADAR_RESET);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<MemoryWithChain | null>(null);
  const [inspector, setInspector] = useState(false);
  const [selCard, setSelCard] = useState<string | null>(null);
  const [tabs, setTabs] = useState<TermTab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [launchSt, setLaunchSt] = useState<LaunchState>({ agent: "claude", mode: "default", prompt: "", project: "", confirm: null });
  const [modal, setModal] = useState<Modal>(null);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(SIDEBAR_KEY) === "1");
  const [focusAlert, setFocusAlert] = useState<string | null>(null);
  const toggleSidebar = useCallback(() => setCollapsed((c) => { localStorage.setItem(SIDEBAR_KEY, c ? "0" : "1"); return !c; }), []);
  const launchInput = useRef<HTMLInputElement>(null);
  const spawnedRuns = useRef(new Set<string>());
  const setLaunch = useCallback((p: Partial<LaunchState>) => setLaunchSt((s) => ({ ...s, ...p })), []);

  const cards = useMemo(() => buildCards(agents, runs), [agents, runs]);
  const liveSessions = agents.flatMap((a) => a.live.filter((l) => l.sessionId || l.lastPrompt || l.runId));
  const working = liveSessions.filter((l) => liveState(l) === "working").length;
  const watching = useMemo(() => new Set(tabs.filter((t) => t.kind === "session" && t.session).map((t) => `${t.session!.agent}:${t.session!.id}`)), [tabs]);

  // ---------- selection ----------
  useEffect(() => {
    if (!selected) { setDetail(null); return; }
    let stale = false;
    api.memory(selected).then((m) => { if (!stale) setDetail(m); }).catch(() => { if (!stale) setDetail(null); });
    return () => { stale = true; };
  }, [selected, api, memories]);

  const openMemory = useCallback((id: string, showInspector = true) => {
    setSelected(id);
    setView("mission");
    setFocus("radar");
    if (showInspector) setInspector(true);
    setModal(null);
  }, []);

  const focusProject = useCallback((name: string) => {
    setProject(name);
    setLaunch({ project: name });
    const { sectors } = layout(memories, radar.rot);
    const i = sectors.findIndex((s) => s.name === name);
    setRadar((v) => ({ ...v, focus: i >= 0 ? i : null }));
  }, [memories, radar.rot, setLaunch]);

  // ---------- terminals ----------
  const addTab = useCallback((t: TermTab) => { setTabs((ts) => [...ts, t]); setActiveTab(t.key); }, []);
  const spawnTab = useCallback(async (title: string, cmd: string, args: string[], cwd: string, env: Record<string, string> = {}, runId?: string) => {
    if (!inTauri) { addTab({ key: `demo:${Date.now()}`, title: `${title} · mock`, kind: "demo", runId, launch: { cmd, args, cwd } }); return; }
    try {
      const ptyId = await ptySpawn({ cmd, args, cwd, env, runId, cols: 100, rows: 30 });
      addTab({ key: `pty:${ptyId}`, title, kind: "pty", ptyId, runId, launch: { cmd, args, cwd } });
    } catch (e) { fail(e); }
  }, [addTab, fail]);

  const closeTab = useCallback((key: string) => {
    setTabs((ts) => {
      const t = ts.find((x) => x.key === key);
      if (t?.ptyId && !t.exited) void ptyKill(t.ptyId).catch(() => {});
      const rest = ts.filter((x) => x.key !== key);
      setActiveTab((a) => (a === key ? rest[rest.length - 1]?.key ?? null : a));
      return rest;
    });
  }, []);
  const markExited = useCallback((key: string) => setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, exited: true } : t))), []);
  const cwdOf = (name: string) => projects.find((p) => p.name === name)?.root ?? "~";
  const newShell = () => void spawnTab(`zsh · ${project || "~"}`, SHELL, ["-l"], cwdOf(project));

  const startInteractive = useCallback(async (run: RunWithLaunch | null, agent: AgentId, mode: PermissionMode, prompt: string, cwd: string, model?: string) => {
    const a = agents.find((x) => x.id === agent);
    // the daemon's adapter builds the real argv (permission flags, model, prompt quirks, HIFZ_* env)
    const fromDaemon = run && !run.launch ? await api.runLaunch(run.id).catch(() => null) : null;
    const spec = run?.launch ?? fromDaemon ?? { ...buildLaunch(a, agent, mode, prompt, model), env: run ? { HIFZ_RUN_PARENT: run.id } : {}, cwd };
    if (run) spawnedRuns.current.add(run.id);
    await spawnTab(`${agent} · ${cwd.split("/").pop() || cwd}`, spec.cmd, spec.args, spec.cwd || cwd, spec.env, run?.id);
  }, [agents, api, spawnTab]);

  // Agent-requested interactive runs (agent_run with headless=false) open a terminal here once running.
  useEffect(() => {
    for (const r of runs) {
      if (r.req.headless || r.req.requestedBy === "ui" || r.terminalId || spawnedRuns.current.has(r.id)) continue;
      if (r.status !== "running" && r.status !== "starting") continue;
      if (Date.now() - Date.parse(r.created) > 5 * 60_000) continue;
      void startInteractive(r, r.req.agent, r.req.mode, r.req.prompt, r.req.cwd, r.req.model);
    }
  }, [runs, startInteractive]);

  const openRunLog = useCallback((run: RunWithLaunch) => {
    const key = `log:${run.id}`;
    if (tabs.some((t) => t.key === key)) setActiveTab(key);
    else addTab({ key, title: `${run.req.agent} · headless`, kind: "log", runId: run.id });
    setBig(false);
  }, [tabs, addTab]);

  // ---------- launch ----------
  const launch = useCallback(async (headless: boolean, confirmed: boolean, agentOverride?: AgentId) => {
    const agent = agentOverride ?? launchSt.agent;
    const { mode } = launchSt;
    const prompt = launchSt.prompt.trim();
    if (mode === "auto" && !confirmed) { setLaunch({ agent, confirm: { headless } }); return; }
    setLaunch({ confirm: null });
    if (headless && !prompt) { toast("headless runs need a prompt"); launchInput.current?.focus(); return; }
    const cwd = cwdOf(launchSt.project);
    let run: RunWithLaunch | null = null;
    try {
      run = await api.createRun({ agent, prompt, cwd, mode, headless, requestedBy: "ui" });
      // Launching from the UI is the user's approval (auto mode was confirmed explicitly above).
      if (run.status === "pending_approval") run = { ...run, ...(await api.runAction(run.id, "approve")) };
    } catch (e) {
      if (api.mode === "live" || headless) { fail(e); return; }
    }
    setLaunch({ prompt: "" });
    setBig(false);
    if (headless && run) openRunLog(run);
    // A mock run id means nothing to a real agent: spawn it unattached when the daemon is down.
    else if (!headless) await startInteractive(api.mode === "mock" ? null : run, agent, mode, prompt, cwd);
  }, [launchSt, api, setLaunch, toast, fail, openRunLog, startInteractive, projects]);

  // ---------- card actions ----------
  const tabForRun = (runId?: string) => (runId ? tabs.find((t) => t.runId === runId || (t.ptyId && runs.find((r) => r.id === runId)?.terminalId === t.ptyId)) : undefined);
  /** Open (or focus) the read-only live log of any agent session. */
  const watch = useCallback((agent: AgentId, l: Pick<LiveSession, "sessionId" | "cwd" | "pid" | "scope">) => {
    if (!l.sessionId) { toast(`${agent} pid ${l.pid} has no readable session yet`); return; }
    const key = `watch:${agent}:${l.sessionId}`;
    setView("mission"); setBig(false);
    if (tabs.some((t) => t.key === key)) { setActiveTab(key); return; }
    addTab({ key, title: `${agent} · ${l.scope.project || l.cwd.replace(/^.*\//, "") || "~"}`, kind: "session", agent, session: { agent, id: l.sessionId, cwd: l.cwd, pid: l.pid } });
  }, [tabs, addTab, toast]);
  const attach = (c: CardModel) => {
    if (c.type === "run") { const t = tabForRun(c.run.id); if (t) setActiveTab(t.key); else openRunLog(c.run); return; }
    if (c.type !== "live") return;
    // a terminal hifz launched is the real thing; everything else gets the live session log
    const t = tabForRun(c.live.runId);
    if (t && t.kind !== "log") { setActiveTab(t.key); setBig(false); return; }
    watch(c.agent.id, c.live);
  };
  const stopLive = (agent: AgentId, pid: number) => {
    const l = agents.find((a) => a.id === agent)?.live.find((x) => x.pid === pid);
    api.stopAgent(agent, pid).then(() => toast(`stopping ${agent} pid ${pid}${l ? ` (${liveWhere(l)})` : ""}`)).catch(fail);
    const t = l?.runId ? tabForRun(l.runId) : undefined;
    if (t?.ptyId && !t.exited) void ptyKill(t.ptyId).catch(() => {});
  };
  const stop = (c: CardModel) => {
    if (c.type === "live") { stopLive(c.agent.id, c.live.pid); return; }
    if (c.type !== "run") return;
    api.runAction(c.run.id, "stop").then(() => toast(`stopped ${c.run.id}`)).catch(fail);
    const t = tabForRun(c.run.id);
    if (t?.ptyId && !t.exited) void ptyKill(t.ptyId).catch(() => {});
  };
  const sessionActs: SessionActs = {
    onStop: stopLive,
    onResume: (t: WatchTarget) => {
      const resume = RESUME[t.agent];
      if (!resume) { toast(`${t.agent} has no resume command`); return; }
      const bin = agents.find((a) => a.id === t.agent)?.bin ?? t.agent;
      toast("continuing the conversation in a new terminal; the original process keeps running");
      void spawnTab(`${t.agent} · resume`, bin, resume(t.id), t.cwd);
    },
  };
  /** Text for an agent: typed into its PTY when hifz launched it, else copied. */
  const handText = (a: Alert, text: string) => {
    const t = a.runId ? tabForRun(a.runId) : undefined;
    if (t?.ptyId && !t.exited) { void ptyWrite(t.ptyId, text).catch(fail); setActiveTab(t.key); setView("mission"); toast("typed into the agent's terminal — review, then press enter"); return; }
    void navigator.clipboard?.writeText(text).then(() => toast(`copied — paste it into ${a.agent} pid ${a.pid}`)).catch(() => toast(text));
  };
  const openAlert = (a: Alert) => { setFocusAlert(a.id); setView("lessons"); setInspector(false); };
  const newLesson = (seed?: { body: string; project: string; note?: string }) => setModal({ type: "editor", spec: {
    title: "New lesson", saveLabel: "Save lesson", note: seed?.note ?? "a mistake agents should not repeat; sent to every agent at session start via hifz_brief",
    initial: { kind: "feedback", body: seed?.body ?? "When …, … — not …, because …", project: seed?.project ?? (project || "*"), tags: [LESSON_TAG], source: { agent: "ui", via: "http" } },
    onSave: (input) => api.write(input).then((r) => toast(`lesson ${r.id} saved`)),
  } });
  const lessonActs: LessonActs = {
    onWatch: (a) => watch(a.agent, { sessionId: a.sessionId, cwd: a.cwd, pid: a.pid, scope: { project: a.project, area: "" } }),
    onNewLesson: newLesson,
    onEdit: (m) => editSupersede(m),
    onOpen: (id) => openMemory(id),
    onHand: handText,
  };
  const cardActs = {
    onSelect: (k: string) => { setSelCard(k); setFocus("agents"); },
    onAttach: attach,
    onStop: stop,
    onOutput: openRunLog,
    onRetry: (r: RunWithLaunch) => api.createRun({ ...r.req, requestedBy: "ui", parentRunId: undefined }).then((nr) => (nr.req.headless ? openRunLog(nr) : startInteractive(nr, nr.req.agent, nr.req.mode, nr.req.prompt, nr.req.cwd, nr.req.model))).catch(fail),
    onApprove: (r: RunWithLaunch, ok: boolean) => api.runAction(r.id, ok ? "approve" : "deny").then((nr) => {
      toast(`${ok ? "approved" : "denied"} ${r.id}`);
      if (ok && !r.req.headless) void startInteractive({ ...r, ...nr }, r.req.agent, r.req.mode, r.req.prompt, r.req.cwd, r.req.model);
    }).catch(fail),
    onNewSession: (agent: AgentId) => { setLaunch({ agent }); void launch(false, false, agent); },
    onLink: (a: AgentInfo) => { const cmd = `hifz install ${a.id}`; void navigator.clipboard?.writeText(cmd).catch(() => {}); toast(`run \`${cmd}\` (copied) to wire hifz into ${a.label}`); },
    onAlert: openAlert,
  };
  const selectAgent = (a: AgentInfo, l: LiveSession) => { setSelCard(`live:${a.id}:${l.pid}`); setFocus("agents"); watch(a.id, l); };

  // ---------- memory actions ----------
  const current = (): Memory | null => detail ?? memories.find((m) => m.id === selected) ?? null;
  const newMemory = (title = "New memory") => setModal({ type: "editor", spec: {
    title, saveLabel: "Write", initial: { kind: "fact", body: "", project: project || "*", source: { agent: "ui", via: "http" } },
    onSave: (input) => api.write(input).then((r) => { toast(`wrote ${r.id}${r.superseded ? ` · supersedes ${r.superseded}` : ""}`); setSelected(r.id); }),
  } });
  const editSupersede = (m: Memory) => setModal({ type: "editor", spec: {
    title: `Supersede ${m.id}`, saveLabel: "Supersede", note: m.key ? `writes a new memory with key "${m.key}"; ${m.id} becomes superseded` : `${m.id} has no key: the new memory links to it and ${m.id} is closed as superseded`,
    initial: { kind: m.kind, body: m.body, key: m.key, project: m.project, area: m.area, tags: m.tags, source: { agent: "ui", via: "http" } },
    onSave: async (input) => {
      if (input.key) {
        const r = await api.write(input);
        if (!r.superseded && input.key !== m.key) await api.close(m.id, "superseded");
        toast(`wrote ${r.id} · supersedes ${r.superseded ?? m.id}`); setSelected(r.id);
      } else {
        const r = await api.write({ ...input, links: [...(input.links ?? []), m.id] });
        await api.close(m.id, "superseded");
        toast(`wrote ${r.id} · ${m.id} superseded`); setSelected(r.id);
      }
    },
  } });
  const editInbox = (it: InboxItem) => setModal({ type: "editor", spec: {
    title: `Keep ${it.id} (edited)`, saveLabel: "Keep", initial: { ...it.candidate },
    note: `${it.session.agent} · ${it.rationale}`,
    onSave: (input) => api.acceptInbox(it.id, input).then((r) => toast(`kept → ${r.id}`)),
  } });
  const markDone = (m: Memory) => api.close(m.id, "done").then(() => { toast(`${m.id} done`); stepMemory(1); }).catch(fail);
  const copyId = (id: string) => navigator.clipboard?.writeText(id).then(() => toast(`copied ${id}`)).catch(() => toast(id));
  const handContext = (m: Memory) => {
    const t = tabs.find((x) => x.key === activeTab);
    if (!t || t.kind === "log" || t.exited) { toast("open an interactive terminal first (L or ⌘T)"); return; }
    const text = `hifz ${m.id} (${m.kind}, ${m.project}): ${m.body.replace(/\s+/g, " ")}`;
    if (t.ptyId) void ptyWrite(t.ptyId, text).catch(fail);
    else terminals.get(t.key)?.write(text);
    terminals.get(t.key)?.focus();
  };

  const stepMemory = (d: number) => {
    const order = stepOrder(memories, radar);
    if (!order.length) return;
    const i = order.findIndex((m) => m.id === selected);
    const next = order[i < 0 ? 0 : (i + d + order.length) % order.length];
    setSelected(next.id);
  };
  const stepCard = (d: number) => {
    if (!cards.length) return;
    const i = cards.findIndex((c) => c.key === selCard);
    setSelCard(cards[i < 0 ? 0 : (i + d + cards.length) % cards.length].key);
  };

  // ---------- keys ----------
  const go = (v: View) => { setView(v); setInspector(false); };
  useKeys((c) => {
    const m = current();
    switch (c) {
      case "mod+k": setModal({ type: "overlay", mode: "palette", initial: "" }); return true;
      case "/": setModal({ type: "overlay", mode: "ask", initial: "" }); return true;
      case "?": setModal({ type: "sheet" }); return true;
      case "mod+,": go("settings"); return true;
      case "shift+alt+m": newMemory("Quick capture"); return true;
      case "p": setModal({ type: "project" }); return true;
      case "n": newMemory(); return true;
      case "1": go("mission"); setFocus("radar"); return true;
      case "2": go("mission"); setFocus("agents"); if (!selCard && cards[0]) setSelCard(cards[0].key); return true;
      case "3": go("inbox"); return true;
      case "4": go("graph"); return true;
      case "6": go("lessons"); return true;
      case "mod+b": toggleSidebar(); return true;
      case "5": go("mission"); setFocus("timeline"); setBig(false); setTimeout(() => document.getElementById("timeline")?.scrollIntoView({ behavior: "smooth", block: "nearest" })); return true;
      case "mod+i": if (selected) setInspector((x) => !x); return true;
      case "Escape":
        if (inspector) setInspector(false);
        else if (view !== "mission") go("mission");
        else if (big) setBig(false);
        else if (radar.focus !== null || radar.kind) setRadar((v) => ({ ...v, focus: null, kind: null }));
        else setSelected(null);
        return true;
    }
    if (m && (view === "mission" || inspector)) {
      if (c === "e") { editSupersede(m); return true; }
      if (c === "d") { void markDone(m); return true; }
      if (c === "shift+l") { setModal({ type: "link", id: m.id }); return true; }
      if (c === "c") { void copyId(m.id); return true; }
      if (c === "mod+Enter") { handContext(m); return true; }
    }
    if (view !== "mission") return;
    const tabN = /^mod\+([1-9])$/.exec(c);
    if (tabN) { const t = tabs[Number(tabN[1]) - 1]; if (t) { setActiveTab(t.key); setBig(false); } return true; }
    const sector = /^alt\+([1-9])$/.exec(c);
    if (sector) { const i = Number(sector[1]) - 1; setRadar((v) => ({ ...v, focus: v.focus === i ? null : i })); return true; }
    const selC = cards.find((x) => x.key === selCard);
    switch (c) {
      case "j": case "ArrowDown": if (focus === "agents") stepCard(1); else stepMemory(1); return true;
      case "k": case "ArrowUp": if (focus === "agents") stepCard(-1); else stepMemory(-1); return true;
      case "Enter": if (focus === "agents" && selC) attach(selC); else if (selected) setInspector(true); return true;
      case "f": { const order = [null, "decision", "fact", "status", "todo", "preference"] as const; setRadar((v) => ({ ...v, kind: order[(order.indexOf(v.kind as never) + 1) % order.length] ?? null })); return true; }
      case "r": setBig((b) => !b); return true;
      case "+": case "=": setRadar((v) => ({ ...v, zoom: Math.min(8, v.zoom * 1.25) })); return true;
      case "-": setRadar((v) => ({ ...v, zoom: Math.max(0.6, v.zoom / 1.25) })); return true;
      case "[": setRadar((v) => ({ ...v, rot: v.rot - Math.PI / 12 })); return true;
      case "]": setRadar((v) => ({ ...v, rot: v.rot + Math.PI / 12 })); return true;
      case "space": setRadar((v) => ({ ...v, paused: !v.paused })); return true;
      case "0": setRadar((v) => ({ ...RADAR_RESET, focus: v.focus, kind: v.kind, paused: v.paused })); return true;
      case "l": void launch(false, false); return true;
      case "shift+mod+l": if (!launchSt.prompt.trim()) { toast("type a prompt, then ⇧⌘⏎ runs headless"); launchInput.current?.focus(); } else void launch(true, false); return true;
      case "a": if (selC) attach(selC); else toast("select an agent card first (2, then J/K)"); return true;
      case "mod+.": {
        const t = tabs.find((x) => x.key === activeTab);
        if (selC) stop(selC);
        else if (t?.session?.pid) stopLive(t.session.agent, t.session.pid);
        return true;
      }
      case "mod+t": newShell(); return true;
      case "mod+w": if (activeTab) closeTab(activeTab); return true;
    }
  }, modal === null);

  // Header search box: any typing opens the palette with that text.
  const paletteActions: PaletteAction[] = [
    { label: "Go to Mission Control", hint: "1", run: () => go("mission") },
    { label: "Go to Inbox", hint: "3", run: () => go("inbox") },
    { label: "Go to Graph", hint: "4", run: () => go("graph") },
    { label: "Go to Lessons", hint: "6", run: () => go("lessons") },
    { label: "New lesson", run: () => newLesson() },
    { label: "Toggle sidebar", hint: "⌘B", run: toggleSidebar },
    { label: "Settings", hint: "⌘,", run: () => go("settings") },
    { label: "New memory", hint: "N", run: () => newMemory() },
    { label: "Switch project", hint: "P", run: () => setModal({ type: "project" }) },
    { label: "New shell terminal", hint: "⌘T", run: newShell },
    { label: "Enlarge radar", hint: "R", run: () => { go("mission"); setBig(true); } },
    { label: "Keyboard shortcuts", hint: "?", run: () => setModal({ type: "sheet" }) },
    ...agents.filter((a) => a.installed).map((a) => ({ label: `Launch ${a.id} in terminal`, run: () => { setLaunch({ agent: a.id }); void launch(false, false, a.id); } })),
  ];

  return (
    <div className="app">
      <header className="header">
        <div className="brand"><span className="brand-mark" />HIFZ</div>
        <div className="crumbs mono"><span className="muted">/</span><span>{VIEW_TITLE[view]}</span>
          <button className="crumb-proj" onClick={() => setModal({ type: "project" })} title="Switch project (P)">{project || "all projects"} <span className="dim">▾</span></button>
        </div>
        <label className="searchbox" onClick={() => setModal({ type: "overlay", mode: "palette", initial: "" })}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>
          <input aria-label="Search" placeholder="search memories, ask, or run a command…" value="" readOnly
            onKeyDown={(e) => { if (e.key.length === 1 && !e.metaKey) { e.preventDefault(); setModal({ type: "overlay", mode: "palette", initial: e.key }); } }} />
          <kbd>⌘K</kbd>
        </label>
        <span className="grow" />
        <div className="stats">
          <button className="stat" onClick={() => { go("mission"); setFocus("agents"); }} title={`${liveSessions.length} live agent sessions · ${working} working`}>
            <span className={`dot${working ? " pulse" : ""}`} style={{ background: working ? C.accent : C.dim }} /><b>{liveSessions.length}</b><span>agents</span>{working > 0 && <span className="accent">{working} working</span>}
          </button>
          {alerts.length > 0 && (() => { const stuck = alerts.filter((a) => a.severity === "warn").length; return (
            <button className={`stat${stuck ? " warn" : ""}`} onClick={() => go("lessons")} title="agents stuck, looping or corrected — open Lessons">
              <span style={{ color: stuck ? undefined : C.amber }}>⚠</span><b>{stuck || alerts.length}</b><span>{stuck ? "stuck" : "alerts"}</span>{stuck && alerts.length > stuck ? <span className="dim">+{alerts.length - stuck}</span> : null}
            </button>); })()}
          <button className="stat" onClick={() => go("inbox")} title="auto-captured candidates waiting for review"><b style={{ color: inbox.length ? C.blue : undefined }}>{inbox.length}</b><span>inbox</span></button>
          <span className="stat" title={`${fmt(health?.counts.chunks ?? 0)} doc chunks indexed · ${writesToday(memories)} written today`}><b>{fmt(health?.counts.memories ?? memories.length)}</b><span>memories</span><span className="dim">+{writesToday(memories)} today</span></span>
        </div>
        {store.index && <span className="badge" title="indexing">⟳ {store.index.phase} {store.index.done}/{store.index.total}</span>}
        {api.mode === "mock" ? <button className="badge warn" onClick={onReconnect} title="daemon unreachable — showing seeded mock data. Click to retry.">mock · retry</button>
          : !store.connected && <span className="badge warn">events offline</span>}
      </header>

      <div className="shell">
        <Sidebar collapsed={collapsed} onToggle={toggleSidebar} view={view} go={go} inbox={inbox.length} alerts={alerts}
          agents={agents} onAgent={selectAgent} projects={projects} project={project} onProject={focusProject}
          mode={api.mode} connected={store.connected} onReconnect={onReconnect} />
      <main className="main">
        <div className="mission" style={view === "mission" ? undefined : { display: "none" }}>
          <AgentCards cards={cards} selected={selCard} cpu={cpu} sessions={sessions} memories={memories} alerts={alerts} watching={watching} act={cardActs}
            launch={<LaunchCard agents={agents} projects={projects} st={launchSt} set={setLaunch} onLaunch={(h, c, a) => void launch(h, c, a)} inputRef={launchInput} />} />
          <div className="mid">
            <Radar memories={memories} agents={agents} alerts={alerts} view={radar} setView={setRadar} big={big} onToggleBig={() => setBig((b) => !b)} selected={selected} detail={detail}
              onSelect={(id) => { setSelected(id); setFocus("radar"); }} onOpen={(id) => openMemory(id)} onAgent={selectAgent} />
            <TerminalPanel tabs={tabs} active={activeTab} setActive={setActiveTab} onClose={closeTab} onExit={markExited} onNewShell={newShell} hidden={big} sessionActs={sessionActs} />
          </div>
          <Timeline sessions={sessions} memories={memories} onMemory={(id) => openMemory(id)} focused={focus === "timeline"} />
        </div>
        {view === "inbox" && <Inbox active keysEnabled={modal === null} onEdit={editInbox} onOpenMemory={(id) => openMemory(id)} />}
        {view === "graph" && <Graph project={project} onOpenMemory={(id) => openMemory(id)} />}
        {view === "lessons" && <Lessons acts={lessonActs} focusAlert={focusAlert} />}
        {view === "settings" && <Settings onShowKeys={() => setModal({ type: "sheet" })} />}
      </main>
      </div>

      {inspector && detail && (
        <aside className="drawer" aria-label="Inspector">
          <div className="modal-head"><span>INSPECTOR</span><span className="grow" /><kbd>⌘I</kbd><button className="btn" onClick={() => setInspector(false)}>close</button></div>
          <div className="modal-body">
            <MemoryCard m={detail} full onOpen={(id) => setSelected(id)} />
            <div className="row wrap">
              <button className="btn" onClick={() => editSupersede(detail)}>Edit = supersede <span className="muted">E</span></button>
              <button className="btn" onClick={() => void markDone(detail)} disabled={detail.status !== "active"}>Done <span className="muted">D</span></button>
              <button className="btn" onClick={() => setModal({ type: "link", id: detail.id })}>Link <span className="muted">⇧L</span></button>
              <button className="btn" onClick={() => void copyId(detail.id)}>Copy id <span className="muted">C</span></button>
              <button className="btn accent" onClick={() => handContext(detail)}>Hand to terminal <span className="muted">⌘⏎</span></button>
            </div>
          </div>
        </aside>
      )}

      {modal?.type === "overlay" && <Overlay mode={modal.mode} initial={modal.initial} project={project} actions={paletteActions} onClose={() => setModal(null)} onOpenMemory={(id) => openMemory(id)} />}
      {modal?.type === "editor" && <MemoryEditor spec={modal.spec} projects={projects} onClose={() => setModal(null)} />}
      {modal?.type === "sheet" && <ShortcutSheet onClose={() => setModal(null)} />}
      {modal?.type === "link" && (
        <PromptModal title={`Link ${modal.id} to…`} placeholder="m12 · file:path · commit:sha · url:https://…" onClose={() => setModal(null)}
          onSubmit={(v) => { const id = modal.id; const m = memories.find((x) => x.id === id) ?? detail; const link = /^(m[0-9a-z]+|file:|commit:|session:|url:)/.test(v) ? v : `file:${v}`;
            api.edit(id, { links: [...(m?.links ?? []), link] }).then(() => { toast(`linked ${id} → ${link}`); setSelected(null); setTimeout(() => setSelected(id)); }).catch(fail); }} />
      )}
      {modal?.type === "project" && (
        <PickerModal title="Switch project" onClose={() => setModal(null)} onPick={(id) => focusProject(id === "__all" ? "" : id)}
          items={[{ id: "__all", label: "all projects" }, ...projects.map((p) => ({ id: p.name, label: p.name, meta: `${p.counts?.memories ?? memories.filter((m) => m.project === p.name).length} memories` }))]} />
      )}

      <div className="toast" aria-live="polite">{store.toasts.map((t) => <div key={t.id} className={t.err ? "err" : ""}>{t.text}</div>)}</div>
    </div>
  );
}
