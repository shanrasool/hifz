import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInbox } from "../src/inbox/index.ts";
import type { InboxItem } from "../src/types.ts";
// Windows may still hold handles on temp dirs (sqlite, cwd) at cleanup; leftovers in tmp are harmless
const rmQuiet = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} };

const root = mkdtempSync(join(tmpdir(), "hifz-inbox-"));
afterAll(() => rmQuiet(root));

const cand = (body: string): Omit<InboxItem, "id" | "created"> => ({
  candidate: { kind: "decision", body, key: "k", project: "p" },
  rationale: "durable", confidence: 0.8, evidence: "user said so", session: { agent: "claude", id: "s1", cwd: "/w/p" },
});

test("missing dir lists empty; remove unknown returns null", () => {
  const inbox = createInbox(join(root, "none"));
  expect(inbox.list()).toEqual([]);
  expect(inbox.remove("i123")).toBeNull();
  expect(inbox.remove("../etc")).toBeNull();
  expect(existsSync(join(root, "none"))).toBe(false);
});

test("add / list / remove", () => {
  const dir = join(root, "inbox");
  const inbox = createInbox(dir);
  const a = inbox.add([cand("one"), cand("two")]);
  const b = inbox.add([{ ...cand("three"), supersedesHint: "m4" }]);
  expect(a.length).toBe(2);
  for (const it of [...a, ...b]) {
    expect(it.id).toMatch(/^i[0-9a-z]+$/);
    expect(it.created).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  }
  expect(new Set([...a, ...b].map((x) => x.id)).size).toBe(3);
  expect(readdirSync(dir).length).toBe(3);
  writeFileSync(join(dir, "ibroken.json"), "{not json");
  writeFileSync(join(dir, "other.txt"), "x");
  const listed = inbox.list();
  expect(listed.map((x) => x.candidate.body)).toEqual(["one", "two", "three"]);
  expect(listed[2]!.supersedesHint).toBe("m4");
  expect(createInbox(dir).list()).toEqual(listed); // persisted
  expect(inbox.remove(a[0]!.id)!.candidate.body).toBe("one");
  expect(inbox.remove(a[0]!.id)).toBeNull();
  expect(inbox.list().map((x) => x.candidate.body)).toEqual(["two", "three"]);
});

test("sorted by created, regardless of id", () => {
  const dir = join(root, "sorted");
  const inbox = createInbox(dir);
  const [x] = inbox.add([cand("late")]);
  writeFileSync(join(dir, "izzz.json"), JSON.stringify({ ...cand("early"), id: "izzz", created: "2020-01-01T00:00:00Z" }));
  expect(inbox.list().map((i) => i.id)).toEqual(["izzz", x!.id]);
});
