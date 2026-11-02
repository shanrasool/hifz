import { describe, expect, test } from "bun:test";
import type { Brain, ChatMessage } from "@hifz/core";
import { LESSON_SYSTEM, buildCapturePrompt, extractCandidates, hasSecret, isAutoLesson, parseCandidates, redact } from "../src/capture.ts";
import { mem } from "./fakes.ts";

const scope = { project: "ghost-ai", area: "server" };
const existing = [
  mem("m10", "Status: perps engine compiles, fills not wired yet.", { kind: "status", key: "status-server", area: "server" }),
  mem("m11", "Use Phoenix for perps because books are deepest.", { key: "perps-venue" }),
  mem("m12", "Add rate limiting to the quote endpoint.", { kind: "todo", key: "quote-rate-limit" }),
  mem("m13", "User wants terse replies.", { kind: "preference", key: "terse", project: "*" }),
];

test("redact hides common secrets and leaves prose alone", () => {
  const s = [
    "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
    "OPENAI_API_KEY=sk-proj-ABCDEFGHIJKLMNOPQRSTUV123456",
    "token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB",
    "aws AKIAIOSFODNN7EXAMPLE",
    "password: hunter2hunter2",
    "postgres://admin:s3cretpw@db.internal:5432/x",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    "pk 0x" + "ab".repeat(32),
    "Authorization: Bearer abcdefghijklmnop.qrstuvwxyz",
  ].join("\n");
  const r = redact(s);
  for (const leak of ["abcdefghijklmnopqrstuvwxyz0123456789", "sk-proj-ABC", "ghp_abc", "AKIAIOSFODNN7EXAMPLE", "hunter2", "s3cretpw", "\nabc\n", "abab", "abcdefghijklmnop.qrs"]) expect(r).not.toContain(leak);
  expect(r).toContain("password: [REDACTED]");
  expect(r).toContain("postgres://[REDACTED]@db.internal");
  const prose = "Decided to use Phoenix for perps because the order books are deeper; commit f2b1400.";
  expect(redact(prose)).toBe(prose);
  expect(hasSecret(prose)).toBe(false);
});

test("prompt carries legacy criteria, existing memories, and redacts when not local", () => {
  const msgs = buildCapturePrompt({ transcript: "user: my key is sk-ant-api03-zzzzzzzzzzzzzzzzzzzzzzzzzz ok", existing, scope, local: false });
  const sys = msgs[0].content;
  for (const s of ["REJECTED:", "status-<area>", "DONE:", "preference", "feedback", "Never capture: secrets", "1-3 terse sentences"]) expect(sys).toContain(s);
  expect(msgs[1].content).toContain("m11 [decision perps-venue]");
  expect(msgs[1].content).toContain("m13 [preference terse] (*)");
  expect(msgs[1].content).not.toContain("zzzzzzzz");
  const local = buildCapturePrompt({ transcript: "x".repeat(30000) + "TAIL", existing: [], scope, local: true });
  expect(local[1].content).toContain("TAIL");
  expect(local[1].content).toContain("earlier transcript cut");
  expect(local[1].content.length).toBeLessThan(25000);
});

const RAW = JSON.stringify({ candidates: [
  { kind: "decision", key: "Auth Flow", body: "Use magic links for login because passwords caused support load.", rationale: "explicit user decision", confidence: 0.95, evidence: "user: lets do magic links, token=abcdef1234567890xyz" },
  { kind: "status", key: "", body: "Perps engine compiles and fills are wired; next is liquidations.", confidence: 0.8, evidence: "" },
  { kind: "decision", key: "", body: "REJECTED: websocket polling for fills, it dropped messages under load.", confidence: 0.7 },
  { kind: "todo", key: "quote-rate-limit", body: "DONE: rate limiting added to the quote endpoint.", supersedes: "m12", confidence: 0.9 },
  { kind: "preference", body: "User wants commit messages in imperative mood, under 60 chars.", confidence: 2 },
  { kind: "decision", key: "perps-venue", body: "Use Phoenix for perps because books are deepest.", confidence: 0.9 },
  { kind: "decision", body: "Use magic links for login because passwords caused support load.", confidence: 0.9 },
  { kind: "opinion", body: "This is not a valid kind of memory at all.", confidence: 0.9 },
  { kind: "fact", body: "short", confidence: 0.9 },
  { kind: "fact", body: "The deploy key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 for prod.", confidence: 0.9 },
  { kind: "fact", body: "Maybe the cache is slow sometimes, unclear.", confidence: 0.1 },
  "garbage",
] });

test("parseCandidates validates, normalizes, dedupes and hints supersedes", () => {
  const out = parseCandidates("Sure! ```json\n" + RAW + "\n```", { existing, scope });
  const bodies = out.map((c) => c.candidate.body);
  expect(out.length).toBe(5);
  expect(bodies).not.toContain("Use Phoenix for perps because books are deepest."); // identical to m11
  expect(bodies.filter((b) => b.startsWith("Use magic links")).length).toBe(1);

  const auth = out.find((c) => c.candidate.key === "auth-flow")!;
  expect(auth.candidate).toEqual({ kind: "decision", body: "Use magic links for login because passwords caused support load.", project: "ghost-ai", area: "server", source: { agent: "capture", via: "inbox" }, key: "auth-flow" });
  expect(auth.evidence).not.toContain("abcdef1234567890xyz");
  expect(auth.supersedesHint).toBeUndefined();

  const status = out.find((c) => c.candidate.kind === "status")!;
  expect(status.candidate.key).toBe("status-server");
  expect(status.supersedesHint).toBe("m10");

  expect(out.find((c) => c.candidate.body.startsWith("REJECTED:"))!.candidate.kind).toBe("decision");
  const done = out.find((c) => c.candidate.kind === "todo")!;
  expect(done.supersedesHint).toBe("m12");
  const pref = out.find((c) => c.candidate.kind === "preference")!;
  expect(pref.candidate.project).toBe("*");
  expect(pref.confidence).toBe(1);
  expect(out[0].confidence).toBeGreaterThanOrEqual(out.at(-1)!.confidence);

  expect(parseCandidates("not json at all", { existing, scope })).toEqual([]);
  expect(parseCandidates("[]", { existing, scope })).toEqual([]);
  expect(parseCandidates('[{"kind":"fact","body":"Vault is a git repo of md files, one per memory."}]', { existing, scope })[0].confidence).toBe(0.5);
});

function fakeBrain(replies: string[]): Brain & { seen: ChatMessage[][] } {
  const seen: ChatMessage[][] = [];
  return { id: "fake", kind: "openai-compatible", seen,
    async info() { throw new Error("unused"); },
    async complete(req) { seen.push(req.messages); expect(req.json).toBe(true); return replies.shift() ?? "{}"; },
    async *ask() {} };
}

test("extractCandidates calls the brain in json mode, retries once on junk, redacts for cloud", async () => {
  const b = fakeBrain(["I think you should remember the auth thing", RAW]);
  const out = await extractCandidates(b, "m", { transcript: "assistant: done. ghp_abcdefghijklmnopqrstuvwxyz0123456789AB", existing, scope, local: false });
  expect(out.length).toBe(5);
  expect(b.seen.length).toBe(2);
  expect(b.seen[0][1].content).not.toContain("ghp_abc");
  expect(b.seen[1].at(-1)!.content).toContain("not valid JSON");

  const none = fakeBrain(['{"candidates":[]}']);
  expect(await extractCandidates(none, "m", { transcript: "hi", existing, scope, local: true })).toEqual([]);
  expect(none.seen.length).toBe(1);
  expect(await extractCandidates(none, "m", { transcript: "  ", existing, scope, local: true })).toEqual([]);
  expect(none.seen.length).toBe(1);
});

describe("lessons", () => {
  const scope = { project: "demo", area: "" } as const;
  test("lesson candidates keep their tag and project; only explicit ones auto-save", () => {
    const raw = JSON.stringify({ candidates: [
      { kind: "feedback", key: "run-tests", body: "When finishing a change, run bun test — not just tsc, because tests caught a regression.", tags: ["lesson"], confidence: 0.95, project: "" },
      { kind: "feedback", key: "lockfile", body: "When adding deps, keep bun.lock committed — not deleted, because CI installs frozen.", tags: ["lesson"], confidence: 0.7, project: "" },
      { kind: "feedback", key: "tone", body: "User wants terse replies with no filler words at all.", confidence: 0.95 },
    ] });
    const c = parseCandidates(raw, { existing: [], scope });
    expect(c[0].candidate).toMatchObject({ kind: "feedback", project: "demo", tags: ["lesson"] });
    expect(c.map(isAutoLesson)).toEqual([true, false, false]);
  });
  test("lessons mode swaps the system prompt", () => {
    const m = buildCapturePrompt({ transcript: "USER: no, wrong", existing: [], scope, local: true, mode: "lessons" });
    expect(m[0].content).toBe(LESSON_SYSTEM);
    expect(buildCapturePrompt({ transcript: "x", existing: [], scope, local: true })[0].content).toContain('tags MUST include "lesson"');
  });
});
