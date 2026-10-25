import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface DaemonInfo { port: number; token: string; pid?: number; version?: string }
export interface HttpReply { status: number; body: string }

export const daemonInfo = () => (inTauri ? invoke<DaemonInfo | null>("daemon_info") : Promise.resolve(null));
export const daemonHttp = (method: string, path: string, body?: unknown) =>
  invoke<HttpReply>("daemon_http", { method, path, body: body ?? null });

export function daemonAsk(body: unknown, onData: (data: string) => void): Promise<void> {
  const ch = new Channel<string>();
  ch.onmessage = onData;
  return invoke("daemon_ask", { body, onEvent: ch });
}

// ---------- PTY ----------
export interface PtySpawn { cmd: string; args: string[]; cwd?: string; env?: Record<string, string>; cols?: number; rows?: number; runId?: string }
export const ptyWrite = (id: string, data: string) => invoke("pty_write", { id, data });
export const ptyResize = (id: string, cols: number, rows: number) => invoke("pty_resize", { id, cols, rows });
export const ptyKill = (id: string) => invoke("pty_kill", { id });
export const popoutGhostty = (cmd: string, args: string[], cwd?: string) => invoke("popout_ghostty", { cmd, args, cwd });

type Out = { id: string; data: string };
type Exit = { id: string; code: number | null };
const outSubs = new Map<string, (d: string) => void>();
const exitSubs = new Map<string, (c: number | null) => void>();
// Output can arrive before a view subscribes (the reader thread starts at spawn): buffer it.
const backlog = new Map<string, string[]>();
const exited = new Map<string, number | null>();
let wired: Promise<UnlistenFn[]> | null = null;

function wire() {
  wired ??= Promise.all([
    listen<Out>("pty:output", ({ payload: p }) => {
      const sub = outSubs.get(p.id);
      if (sub) sub(p.data);
      else backlog.set(p.id, [...(backlog.get(p.id) ?? []), p.data]);
    }),
    listen<Exit>("pty:exit", ({ payload: p }) => {
      const sub = exitSubs.get(p.id);
      if (sub) sub(p.code);
      else exited.set(p.id, p.code);
    }),
  ]);
  return wired;
}

export async function ptySpawn(s: PtySpawn): Promise<string> {
  await wire();
  return invoke<string>("pty_spawn", { ...s });
}

/** Subscribe a terminal view to one PTY; flushes anything that arrived before it mounted. */
export function onPty(id: string, onOut: (d: string) => void, onExit: (c: number | null) => void): () => void {
  outSubs.set(id, onOut);
  exitSubs.set(id, onExit);
  for (const d of backlog.get(id) ?? []) onOut(d);
  backlog.delete(id);
  if (exited.has(id)) { onExit(exited.get(id) ?? null); exited.delete(id); }
  return () => { outSubs.delete(id); exitSubs.delete(id); };
}
