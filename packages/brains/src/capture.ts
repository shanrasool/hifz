// Auto-capture: a brain reads a transcript slice and proposes durable memories for the inbox.
import type { Brain, InboxItem, Kind, Memory, Scope, WriteInput } from "@hifz/core";
import { GLOBAL_PROJECT, KINDS } from "@hifz/core";
import { clip, extractJson, oneLine } from "./prompt.ts";

// Local stand-in; the integrator swaps in @hifz/core's redact().
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED:private-key]"],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, "[REDACTED:anthropic-key]"],
  [/\bsk-(proj-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED:openai-key]"],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g, "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/g, "[REDACTED:github-token]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[REDACTED:slack-token]"],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:google-key]"],
  [/\b(sk|rk|pk)_live_[0-9A-Za-z]{20,}/g, "[REDACTED:stripe-key]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED:jwt]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{16,}/g, "$1 [REDACTED]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@\/]+:[^\s@\/]+@/gi, "$1[REDACTED]@"],
  [/\b(0x)?[0-9a-fA-F]{64}\b/g, "[REDACTED:hex-key]"], // eth private keys (also hides 32-byte hashes; acceptable)
  [/\b[1-9A-HJ-NP-Za-km-z]{86,88}\b/g, "[REDACTED:base58-key]"], // solana keypair secret
  [/\[(\s*\d{1,3}\s*,){63}\s*\d{1,3}\s*\]/g, "[REDACTED:keypair-bytes]"],
  [/((?:api[_-]?key|secret|token|passw(?:or)?d|pwd|private[_-]?key|client[_-]?secret|auth)["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/gi, "$1[REDACTED]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}
export const hasSecret = (s: string) => redact(s) !== s;

export const MAX_TRANSCRIPT = 24_000;
export const MAX_CANDIDATES = 8;
export const MIN_CONFIDENCE = 0.3;

export const CAPTURE_SYSTEM = `You curate a long-term memory store for AI coding agents. From a coding-session transcript, extract ONLY durable facts a future session would need. Most sessions yield 0-3 items; returning none is normal and good.

Capture exactly these, nothing else:
- decision: a choice that was made AND why ("Use X for Y because Z").
- decision starting "REJECTED:": a gotcha, dead end or rejected approach and why it failed, so nobody retries it.
- status: the current state of a piece of work after a change (what works, what's next). key MUST be "status-<area>" (or "status" when there is no area); it replaces the previous status.
- todo: work found but not done. A todo that this session FINISHED and that matches an existing memory: kind "todo", same key, body starting "DONE:", supersedes = that id.
- preference: how the user wants agents to work (style, tools, process). project "*" unless clearly project-specific.
- feedback: a user correction of agent behaviour ("don't do X, do Y"). project "*" unless clearly project-specific.
- lesson (kind "feedback", tags MUST include "lesson"): a mistake an agent made in this session and how it was fixed — the user corrected it, or a command/approach failed repeatedly before something else worked. Body: "When <situation>, <do this> — not <what went wrong>, because <why>." project = current project ("") unless it applies to every project ("*").
- fact / reference: only stable, non-obvious facts or pointers (paths, URLs, commands) that are hard to rediscover.

Never capture: secrets, keys, tokens, passwords, private data; transient debugging chatter; things obvious from the code or git log; anything already stated by an existing memory (unless it changed: then reuse its key and set supersedes to its id).

Each body: 1-3 terse sentences, standalone (no "we"/"this session"), include the why. key: stable kebab-case topic slug (reuse an existing key when it is the same topic).

Output JSON only:
{"candidates":[{"kind":"decision","key":"auth-flow","body":"…","area":"","project":"","tags":[],"supersedes":null,"rationale":"why this is durable","confidence":0.0-1.0,"evidence":"short verbatim transcript excerpt"}]}
Use "project":"" for the current project. confidence: 0.9+ explicit decision/correction by the user, 0.6-0.8 clearly implied, below 0.5 skip it.`;

type Candidate = Omit<InboxItem, "id" | "created" | "session">;

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
const norm = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
export function similarity(a: string, b: string): number {
  const A = norm(a), B = norm(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

function existingBlock(existing: Memory[], scope: Scope): string {
  const rel = existing.filter((m) => m.status === "active" && (m.project === scope.project || m.project === GLOBAL_PROJECT)).slice(0, 80);
  return rel.length ? rel.map((m) => `${m.id} [${m.kind}${m.key ? " " + m.key : ""}] (${m.project}${m.area ? "/" + m.area : ""}) ${clip(oneLine(m.body), 160)}`).join("\n") : "(none)";
}

// self-improvement review: same output contract, lessons only
export const LESSON_SYSTEM = `You review a coding-session transcript to find the agent's mistakes so future agents never repeat them. Look for: the user correcting or pushing back on the agent; tool calls or commands failing repeatedly before a different approach worked; wrong assumptions about the codebase, tools or environment; work that had to be undone or redone.

For each real, reusable mistake output one candidate with kind "feedback", tags ["lesson"], body "When <situation>, <do this> — not <what went wrong>, because <why>." (1-2 terse sentences, standalone, agent-neutral). project "" for the current project, "*" if it applies everywhere. key: stable kebab-case slug of the topic, reuse an existing key if the same lesson already exists (then set supersedes to its id). Skip one-off typos, flaky network errors, and anything an existing memory already says. Most sessions yield 0-2 lessons; none is normal.

Output JSON only:
{"candidates":[{"kind":"feedback","key":"…","body":"…","area":"","project":"","tags":["lesson"],"supersedes":null,"rationale":"what went wrong","confidence":0.0-1.0,"evidence":"short verbatim transcript excerpt"}]}
confidence: 0.9+ the user explicitly corrected the agent, 0.6-0.8 clear self-corrected failure, below 0.5 skip it.`;

export function buildCapturePrompt(input: { transcript: string; existing: Memory[]; scope: Scope; local: boolean; mode?: "capture" | "lessons" }) {
  let t = input.local ? input.transcript : redact(input.transcript);
  if (t.length > MAX_TRANSCRIPT) t = "…(earlier transcript cut)…\n" + t.slice(-MAX_TRANSCRIPT);
  const existing = input.local ? existingBlock(input.existing, input.scope) : redact(existingBlock(input.existing, input.scope));
  return [
    { role: "system" as const, content: input.mode === "lessons" ? LESSON_SYSTEM : CAPTURE_SYSTEM },
    { role: "user" as const, content: `Current project: ${input.scope.project || "(none)"}; area: ${input.scope.area || "(none)"}.\n\nExisting active memories:\n${existing}\n\nTranscript:\n<<<\n${t}\n>>>\n\nReturn the JSON.` },
  ];
}

// Strict validation of model output; drops anything malformed rather than guessing.
export function parseCandidates(raw: string, input: { existing: Memory[]; scope: Scope }): Candidate[] {
  let j: any;
  try { j = extractJson(raw); } catch { return []; }
  const list: any[] = Array.isArray(j) ? j : Array.isArray(j?.candidates) ? j.candidates : Array.isArray(j?.memories) ? j.memories : [];
  const active = input.existing.filter((m) => m.status === "active");
  const out: Candidate[] = [];
  for (const c of list) {
    if (!c || typeof c !== "object") continue;
    const kind = String(c.kind ?? "").toLowerCase() as Kind;
    if (!(KINDS as readonly string[]).includes(kind)) continue;
    const body = typeof c.body === "string" ? c.body.trim() : "";
    if (body.length < 12 || body.length > 700 || hasSecret(body)) continue;
    const confidence = Math.max(0, Math.min(1, Number.isFinite(Number(c.confidence)) ? Number(c.confidence) : 0.5));
    if (confidence < MIN_CONFIDENCE) continue;
    const area = typeof c.area === "string" && c.area.trim() ? c.area.trim() : input.scope.area;
    const tags = (Array.isArray(c.tags) ? c.tags : typeof c.tags === "string" ? c.tags.split(",") : []).map((t: unknown) => slug(String(t))).filter(Boolean).slice(0, 6);
    const lesson = kind === "feedback" && tags.includes("lesson"); // lessons default to the current project, plain feedback to global
    const rawProject = typeof c.project === "string" ? c.project.trim() : "";
    const project = rawProject === GLOBAL_PROJECT || rawProject === "_global" ? GLOBAL_PROJECT
      : rawProject && rawProject !== input.scope.project ? rawProject
      : (kind === "preference" || (kind === "feedback" && !lesson)) && !rawProject ? GLOBAL_PROJECT : input.scope.project || GLOBAL_PROJECT;
    let key = slug(typeof c.key === "string" ? c.key : "");
    if (kind === "status") key = key.startsWith("status") ? key : area ? `status-${slug(area)}` : "status";

    const sameProject = active.filter((m) => m.project === project);
    const byId = typeof c.supersedes === "string" ? active.find((m) => m.id === c.supersedes.trim()) : undefined;
    const byKey = key ? sameProject.find((m) => m.key === key) : undefined;
    const twin = active.find((m) => similarity(m.body, body) >= 0.8);
    if (twin && (!byKey || twin.id === byKey.id) && twin.kind === kind) continue; // already known, nothing changed
    if (out.some((o) => (key && o.candidate.key === key && o.candidate.project === project) || similarity(o.candidate.body, body) >= 0.8)) continue;
    const hint = byKey ?? (byId && byId.project === project ? byId : undefined)
      ?? sameProject.find((m) => m.kind === kind && similarity(m.body, body) >= 0.5);

    const candidate: WriteInput = { kind, body, project, area, source: { agent: "capture", via: "inbox" },
      ...(hint && !key && hint.key ? { key: hint.key } : key ? { key } : {}), ...(tags.length ? { tags } : {}) };
    out.push({
      candidate,
      rationale: clip(oneLine(String(c.rationale ?? "")), 240),
      confidence,
      evidence: clip(redact(oneLine(String(c.evidence ?? ""))), 280),
      ...(hint ? { supersedesHint: hint.id } : {}),
    });
  }
  return out.sort((a, b) => b.confidence - a.confidence).slice(0, MAX_CANDIDATES);
}

export const AUTO_LESSON_CONFIDENCE = 0.9;
/** Lessons the user stated outright are saved without review; everything else goes to the inbox. */
export const isAutoLesson = (c: Candidate) =>
  c.candidate.kind === "feedback" && c.confidence >= AUTO_LESSON_CONFIDENCE && (Array.isArray(c.candidate.tags) ? c.candidate.tags : []).includes("lesson");

export async function extractCandidates(brain: Brain, model: string, input: { transcript: string; existing: Memory[]; scope: Scope; local: boolean; mode?: "capture" | "lessons" }): Promise<Candidate[]> {
  if (!input.transcript.trim()) return [];
  const messages = buildCapturePrompt(input);
  let raw = await brain.complete({ model, messages, json: true, maxTokens: 2000 });
  let out = parseCandidates(raw, input);
  if (!out.length && !looksEmpty(raw)) {
    // one retry when the model produced something that wasn't valid JSON
    raw = await brain.complete({ model, json: true, maxTokens: 2000, messages: [...messages, { role: "assistant", content: raw }, { role: "user", content: 'That was not valid JSON. Reply with only {"candidates":[...]}.' }] });
    out = parseCandidates(raw, input);
  }
  return out;
}

function looksEmpty(raw: string): boolean {
  try { const j: any = extractJson(raw); return Array.isArray(j) || Array.isArray(j?.candidates) || Array.isArray(j?.memories); } catch { return false; }
}
