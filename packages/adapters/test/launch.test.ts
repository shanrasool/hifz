// launch argv + permission modes (flags verified against `<bin> --help` on the dev machine; see tasks/reports/adapters.md).
import { expect, test } from "bun:test";
import type { AgentAdapter, AgentId, PermissionMode, RunRequest } from "@hifz/core";
import { HifzError } from "@hifz/core";
import { createAdapters } from "../src/index.ts";
import { noExec } from "./helpers.ts";

const BINS: Record<AgentId, string> = { claude: "/b/claude", codex: "/b/codex", opencode: "/b/opencode", gemini: "/b/gemini", agy: "/b/agy", cursor: "/b/cursor-agent" };
const ads = Object.fromEntries(createAdapters({ home: "/nonexistent-home", exec: noExec, bins: BINS }).map((a) => [a.id, a])) as Record<AgentId, AgentAdapter>;
const req = (agent: AgentId, o: Partial<RunRequest> = {}): RunRequest => ({ agent, prompt: "fix it; rm -rf / $(x)", cwd: "/work/demo", mode: "default", headless: true, requestedBy: "ui", ...o });
const ENV = { PATH: "/usr/bin", HIFZ_RUN_PARENT: "r1" };

test("permission mode tables", () => {
  const table = Object.fromEntries(Object.values(ads).map((a) => [a.id, Object.fromEntries(a.permissionModes.map((m) => [m.mode, [m.flags.join(" "), m.requiresApproval]]))]));
  expect(table).toEqual({
    claude: { default: ["", false], plan: ["--permission-mode plan", false], "accept-edits": ["--permission-mode acceptEdits", false], auto: ["--dangerously-skip-permissions", true] },
    codex: { default: ["", false], plan: ["--sandbox read-only", false], "accept-edits": ["--sandbox workspace-write", false], auto: ["--dangerously-bypass-approvals-and-sandbox", true] },
    opencode: { default: ["", false], plan: ["--agent plan", false], auto: ["--auto", true] },
    gemini: { default: ["--approval-mode default", false], plan: ["--approval-mode default", false], "accept-edits": ["--approval-mode auto_edit", false], auto: ["--approval-mode yolo", true] },
    agy: { default: ["", false], plan: ["--mode plan", false], "accept-edits": ["--mode accept-edits", false], auto: ["--dangerously-skip-permissions", true] },
    cursor: { default: ["", false], auto: ["--force", true] },
  });
  // every mode that skips prompts entirely must need approval
  for (const a of Object.values(ads)) for (const m of a.permissionModes) if (/dangerously|yolo|--force|--auto\b/.test(m.flags.join(" "))) expect(m.requiresApproval).toBe(true);
});

test("headless argv: prompt is one argv element or stdin, never shell-interpolated", () => {
  const P = "fix it; rm -rf / $(x)";
  const cases: [AgentId, PermissionMode, string[], boolean][] = [
    ["claude", "auto", ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--model", "m1"], true],
    ["codex", "plan", ["exec", "--json", "--skip-git-repo-check", "-C", "/work/demo", "--sandbox", "read-only", "-m", "m1"], true],
    ["opencode", "plan", ["run", "--format", "json", "--agent", "plan", "-m", "m1", P], false],
    ["gemini", "accept-edits", ["--output-format", "stream-json", "--approval-mode", "auto_edit", "-m", "m1"], true],
    ["agy", "plan", ["--mode", "plan", "--model", "m1", "--output-format", "stream-json", "-p", P], false],
    ["cursor", "auto", ["-p", "--output-format", "stream-json", "--force", "--model", "m1", P], false],
  ];
  for (const [id, mode, args, stdin] of cases) {
    const s = ads[id].launch(req(id, { mode, model: "m1" }), ENV);
    expect([id, s.cmd, s.args]).toEqual([id, BINS[id], args]);
    expect(s.stdinPrompt).toBe(stdin ? P : undefined);
    expect(s.cwd).toBe("/work/demo");
    expect(s.env).toEqual({ PATH: "/usr/bin", HIFZ_RUN_PARENT: "r1", HIFZ_AGENT: id });
  }
});

test("interactive argv", () => {
  const P = "fix it; rm -rf / $(x)";
  const got = Object.fromEntries(Object.values(ads).map((a) => [a.id, a.launch(req(a.id, { headless: false, mode: "default" }), {}).args]));
  expect(got).toEqual({
    claude: [P],
    codex: ["-C", "/work/demo", P],
    opencode: [`--prompt=${P}`],
    gemini: ["--approval-mode", "default", `--prompt-interactive=${P}`],
    agy: [`--prompt-interactive=${P}`],
    cursor: [P],
  });
  expect(ads.claude.launch(req("claude", { headless: false, prompt: "" }), {}).args).toEqual([]);
});

test("prompts that look like flags are protected", () => {
  const P = "--help me";
  expect(ads.opencode.launch(req("opencode", { prompt: P }), {}).args.slice(-2)).toEqual(["--", P]);
  expect(ads.cursor.launch(req("cursor", { prompt: P }), {}).args.slice(-2)).toEqual(["--", P]);
  expect(ads.claude.launch(req("claude", { prompt: P, headless: false }), {}).args).toEqual(["--", P]);
  expect(ads.agy.launch(req("agy", { prompt: P }), {}).args.slice(-1)).toEqual([" " + P]);
  expect(ads.claude.launch(req("claude", { prompt: P }), {}).stdinPrompt).toBe(P);
});

test("parentRunId fills HIFZ_RUN_PARENT only when env lacks it", () => {
  expect(ads.codex.launch(req("codex", { parentRunId: "r9" }), {}).env).toEqual({ HIFZ_AGENT: "codex", HIFZ_RUN_PARENT: "r9" });
  expect(ads.codex.launch(req("codex", { parentRunId: "r9" }), { HIFZ_RUN_PARENT: "r2" }).env.HIFZ_RUN_PARENT).toBe("r2");
});

test("unsupported modes are rejected", () => {
  expect(() => ads.cursor.launch(req("cursor", { mode: "plan" }), {})).toThrow(HifzError);
  expect(() => ads.opencode.launch(req("opencode", { mode: "accept-edits" }), {})).toThrow(/does not support/);
});
