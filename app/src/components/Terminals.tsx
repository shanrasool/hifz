import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { inTauri, onPty, popoutGhostty, ptyResize, ptyWrite } from "../api/tauri";
import { useStore } from "../store";
import { agentHue } from "../ui";
import { SessionView, type SessionActs, type WatchTarget } from "./SessionView";

export interface TermTab {
  key: string;
  title: string;
  kind: "pty" | "log" | "demo" | "session"; // pty = real PTY · log = headless run output · demo = mock (no Tauri) · session = live transcript of any agent
  agent?: string; // for the tab's colour mark
  session?: WatchTarget;
  ptyId?: string;
  runId?: string;
  launch?: { cmd: string; args: string[]; cwd?: string };
  exited?: boolean;
}

/** Live xterm instances by tab key, so the app can hand context to the active terminal. */
export const terminals = new Map<string, Terminal>();

const THEME = {
  background: "#070708", foreground: "#C8C8CE", cursor: "#3DD68C", cursorAccent: "#070708", selectionBackground: "#1C5138",
  black: "#0A0A0B", red: "#F09A9A", green: "#3DD68C", yellow: "#E6C07B", blue: "#5B9BF0", magenta: "#B49CF0", cyan: "#6FC7C7", white: "#C8C8CE",
  brightBlack: "#6F6F78", brightRed: "#F5B5B5", brightGreen: "#7BE6B2", brightYellow: "#F0D49A", brightBlue: "#8DBBF5", brightMagenta: "#CBB8F5", brightCyan: "#9ADADA", brightWhite: "#EDEDED",
};

const G = "\x1b[38;2;61;214;140m", B = "\x1b[38;2;91;155;240m", M = "\x1b[38;2;154;154;160m", R = "\x1b[0m";
const DEMO = [
  `${M}❯${R} radar should be able to be enlarged`, "",
  `${G}●${R} Bash  agy -p "Read PROMPTS.md… generate ONE image…"`, `  ${M}⎿  running in background · id bs3iarkrj${R}`, "",
  `${G}●${R} hifz_search  q="ui radar dashboard"`, `  ${M}⎿  m203 * status:wave-u  Wave U code complete on branch wave-u…${R}`, "",
  `${G}●${R} Write  canvas/MissionControl.dc.html`, `  ${M}⎿  accent → green · radar enlarge toggle${R}`, "",
  `${B}◆ hifz${R} ${M}candidate → inbox: "UI direction = Mission Control, green accent" (decision)${R}`, "",
  `${M}(mock terminal — run inside the hifz app with a daemon for real PTYs)${R}`, "",
].join("\r\n");

function XtermView({ tab, active, onExit }: { tab: TermTab; active: boolean; onExit: (key: string) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const { api, onRunOutput } = useStore();

  useEffect(() => {
    let disposed = false;
    const term = new Terminal({
      fontFamily: '"IBM Plex Mono", ui-monospace, monospace', fontSize: 12, lineHeight: 1.35, theme: THEME, cursorBlink: true,
      allowProposedApi: false, scrollback: 10_000, macOptionIsMeta: true, disableStdin: tab.kind === "log",
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    fitRef.current = fit;
    // ⌘ combos belong to the app (tabs, palette); everything else goes to the PTY.
    term.attachCustomKeyEventHandler((e) => !e.metaKey);
    terminals.set(tab.key, term);
    const cleanups: (() => void)[] = [];

    void document.fonts.load('12px "IBM Plex Mono"').catch(() => {}).finally(() => {
      if (disposed || !host.current) return;
      term.open(host.current);
      try { fit.fit(); } catch { /* hidden */ }
      if (tab.kind === "pty" && tab.ptyId) {
        const id = tab.ptyId;
        cleanups.push(onPty(id, (d) => term.write(d), (code) => { term.write(`\r\n\x1b[38;2;111;111;120m[process exited${code === null ? "" : ` ${code}`}]\x1b[0m\r\n`); onExit(tab.key); }));
        const sub = term.onData((d) => { void ptyWrite(id, d).catch(() => {}); });
        const rs = term.onResize(({ cols, rows }) => { void ptyResize(id, cols, rows).catch(() => {}); });
        cleanups.push(() => { sub.dispose(); rs.dispose(); });
        void ptyResize(id, term.cols, term.rows).catch(() => {});
      } else if (tab.kind === "log" && tab.runId) {
        const runId = tab.runId;
        let offset = 0;
        const take = (text: string, at: number) => { if (at + text.length > offset) { term.write(text.slice(Math.max(0, offset - at))); offset = at + text.length; } };
        const pull = async () => {
          try {
            const o = await api.runOutput(runId, offset);
            if (disposed) return;
            take(o.text, o.offset - o.text.length);
            if (o.done) { clearInterval(timer); onExit(tab.key); }
          } catch { clearInterval(timer); }
        };
        const timer = setInterval(pull, 1500);
        void pull();
        // run.output events only trigger a pull: /output offsets are authoritative, so nothing is written twice.
        cleanups.push(onRunOutput(runId, () => void pull()), () => clearInterval(timer));
      } else {
        term.write(DEMO);
        let line = "";
        const sub = term.onData((d) => {
          if (d === "\r") { term.write(`\r\n${M}(mock) ${line || "…"}${R}\r\n`); line = ""; }
          else if (d === "\x7f") { if (line) { line = line.slice(0, -1); term.write("\b \b"); } }
          else if (d >= " ") { line += d; term.write(d); }
        });
        cleanups.push(() => sub.dispose());
      }
    });

    const ro = new ResizeObserver(() => { if (host.current?.offsetWidth) { try { fit.fit(); } catch { /* not ready */ } } });
    if (host.current) ro.observe(host.current);
    return () => { disposed = true; ro.disconnect(); cleanups.forEach((c) => c()); terminals.delete(tab.key); term.dispose(); };
  }, [tab.key]);

  useEffect(() => {
    if (!active) return;
    requestAnimationFrame(() => { try { fitRef.current?.fit(); } catch { /* */ } terminals.get(tab.key)?.focus(); });
  }, [active, tab.key]);

  return <div className="term-view" ref={host} style={{ display: active ? "block" : "none" }} />;
}

export function TerminalPanel({ tabs, active, setActive, onClose, onExit, onNewShell, hidden, sessionActs }: {
  tabs: TermTab[]; active: string | null; setActive: (k: string) => void; onClose: (k: string) => void; onExit: (k: string) => void; onNewShell: () => void; hidden?: boolean; sessionActs: SessionActs;
}) {
  const { fail } = useStore();
  const cur = tabs.find((t) => t.key === active);
  return (
    <section className="terms" style={hidden ? { display: "none" } : undefined} aria-label="Terminals">
      <div className="tabs" role="tablist">
        {tabs.map((t, i) => (
          <button key={t.key} role="tab" className="tab" aria-selected={t.key === active} onClick={() => setActive(t.key)} title={`⌘${i + 1}`}>
            {t.agent && <span className="tab-mark" style={{ background: agentHue(t.agent) }} />}
            {t.kind === "session" && <span className="dim">◉</span>}
            <span style={t.exited ? { opacity: 0.55 } : undefined}>{t.title}</span>
            <span className="x" role="button" aria-label="Close tab" onClick={(e) => { e.stopPropagation(); onClose(t.key); }}>×</span>
          </button>
        ))}
        <span className="grow" />
        {cur?.launch && inTauri && (
          <button className="btn" style={{ margin: "0 4px" }} title="Open this command in Ghostty"
            onClick={() => { const l = cur.launch!; popoutGhostty(l.cmd, l.args, l.cwd).catch(fail); }}>⧉ Ghostty</button>
        )}
        <span className="tab" style={{ cursor: "default" }}>⌘T new · ⌘W close · ⌘1-9 tab</span>
      </div>
      <div className="term-host">
        {tabs.map((t) => t.kind === "session" && t.session
          ? <SessionView key={t.key} target={t.session} active={t.key === active} acts={sessionActs} />
          : <XtermView key={t.key} tab={t} active={t.key === active} onExit={onExit} />)}
        {tabs.length === 0 && (
          <div className="term-empty">
            <span>no terminals</span>
            <span className="dim">L launch an agent · ⌘T new shell · A watch the selected agent</span>
            <button className="btn" onClick={onNewShell}>New shell</button>
          </div>
        )}
      </div>
    </section>
  );
}
