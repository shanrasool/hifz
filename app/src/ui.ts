import type { AgentId, Kind, LiveState } from "./types";

export const C = {
  accent: "#3DD68C", accentDim: "#1C5138", accentLine: "#24704C", accentFaint: "#0F1E18",
  blue: "#5B9BF0", blueDim: "#1F3557", blueLight: "#8DBBF5", danger: "#F09A9A",
  text: "#EDEDED", text2: "#C8C8CE", muted: "#9A9AA0", dim: "#6F6F78", line: "#2A2A2E", grid: "#26262A",
  idle: "#3A3A40", term: "#070708", amber: "#E6C07B", violet: "#B49CF0", cyan: "#6FC7C7", coral: "#E8956B",
};

/** Ring bands on the radar, inner → outer (matches the mockup's labels). */
export const RINGS: { label: string; kinds: Kind[]; r0: number; r1: number; color: string }[] = [
  { label: "decision", kinds: ["decision"], r0: 70, r1: 110, color: C.blue },
  { label: "fact", kinds: ["fact"], r0: 110, r1: 160, color: "#A6A6AE" },
  { label: "status", kinds: ["status"], r0: 160, r1: 200, color: C.accent },
  { label: "todo", kinds: ["todo"], r0: 200, r1: 235, color: C.amber },
  { label: "pref + ref", kinds: ["preference", "feedback", "reference"], r0: 235, r1: 280, color: C.violet },
];
export const ringOf = (k: Kind) => RINGS.find((r) => r.kinds.includes(k)) ?? RINGS[4];
export const kindColor = (k: Kind) => ringOf(k).color;

export const AGENT_IDS: AgentId[] = ["opencode", "claude", "codex", "gemini", "agy", "cursor"];

/** One distinct hue per agent, used everywhere an agent is drawn (cards, tabs, sidebar, radar blips). */
export const AGENT_HUE: Record<string, string> = { claude: C.coral, codex: "#D4D4DA", opencode: C.blue, gemini: C.violet, agy: C.cyan, cursor: C.amber };
export const agentHue = (a: string) => AGENT_HUE[a] ?? C.text2;

export const STATE_META: Record<LiveState, { label: string; color: string; hint: string }> = {
  working: { label: "working", color: C.accent, hint: "running tools or thinking" },
  waiting: { label: "waiting", color: C.blue, hint: "turn finished — waiting for you" },
  idle: { label: "idle", color: C.dim, hint: "no recent activity" },
  stuck: { label: "stuck", color: C.danger, hint: "failing or looping — see the alert" },
};

/** Stable colour per project (radar sectors, graph clusters). */
const PROJECT_PALETTE = ["#3DD68C", "#5B9BF0", "#E6C07B", "#B49CF0", "#6FC7C7", "#E8956B", "#F09A9A", "#9ED46B", "#D48FD0", "#8DBBF5"];
export const projectColor = (p: string) => (p === "*" ? C.text2 : PROJECT_PALETTE[Math.floor(hash01(p, 7) * PROJECT_PALETTE.length)]);

/** "#rrggbb" + alpha → rgba() for canvas. */
export function hexA(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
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
