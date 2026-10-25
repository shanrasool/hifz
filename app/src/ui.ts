import type { AgentId, Kind } from "./types";

export const C = {
  accent: "#3DD68C", accentDim: "#1C5138", accentLine: "#24704C", accentFaint: "#0F1E18",
  blue: "#5B9BF0", blueDim: "#1F3557", blueLight: "#8DBBF5", danger: "#F09A9A",
  text: "#EDEDED", text2: "#C8C8CE", muted: "#9A9AA0", dim: "#6F6F78", line: "#2A2A2E", grid: "#26262A",
  idle: "#3A3A40", term: "#070708",
};

/** Ring bands on the radar, inner → outer (matches the mockup's labels). */
export const RINGS: { label: string; kinds: Kind[]; r0: number; r1: number; color: string }[] = [
  { label: "decision", kinds: ["decision"], r0: 70, r1: 110, color: C.blue },
  { label: "fact", kinds: ["fact"], r0: 110, r1: 160, color: "#8E8E96" },
  { label: "status", kinds: ["status"], r0: 160, r1: 200, color: C.accent },
  { label: "todo", kinds: ["todo"], r0: 200, r1: 235, color: C.text },
  { label: "pref + ref", kinds: ["preference", "feedback", "reference"], r0: 235, r1: 280, color: "#5E5E66" },
];
export const ringOf = (k: Kind) => RINGS.find((r) => r.kinds.includes(k)) ?? RINGS[4];
export const kindColor = (k: Kind) => ringOf(k).color;

export const AGENT_IDS: AgentId[] = ["opencode", "claude", "codex", "gemini", "agy", "cursor"];
export const agentColors = (a: string) =>
  ({
    claude: { bar: C.accentDim, live: C.accent, mark: C.text },
    codex: { bar: "#2A2A2E", live: "#4A4A50", mark: C.text2 },
    opencode: { bar: C.blueDim, live: "#2C4C7D", mark: C.blueLight },
    agy: { bar: C.blue, live: C.blue, mark: C.text },
    gemini: { bar: "#24354A", live: C.blue, mark: C.blueLight },
    cursor: { bar: "#2A2A2E", live: "#4A4A50", mark: C.text2 },
  })[a] ?? { bar: "#2A2A2E", live: "#4A4A50", mark: C.text2 };

export function ago(isoOrMs: string | number | undefined, now = Date.now()): string {
  if (!isoOrMs) return "";
  const t = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

export const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5);
export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export const fmt = (n: number) => n.toLocaleString("en-US");

/** Stable 0..1 hash for deterministic radar placement. */
export function hash01(s: string, salt = 0): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

export const isTypingTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || !!el.closest?.(".xterm");
};

export const citeRe = /\[(m[0-9a-z]{1,12}|c[0-9]+)\]/g;
