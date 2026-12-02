import { expect, test } from "bun:test";
import type { ProviderConfig } from "@hifz/core";
import { resolveChoice } from "../src/auto.ts";

const providers: ProviderConfig[] = [
  { id: "claude", kind: "claude" }, { id: "opencode", kind: "opencode" }, { id: "ollama", kind: "openai-compatible", baseURL: "http://127.0.0.1:11434/v1" },
];
const has = (...bins: string[]) => (b: string) => (bins.includes(b) ? `/usr/bin/${b}` : null);

test("explicit choices pass through untouched", () => {
  expect(resolveChoice("search", { provider: "ollama", model: "gemma" }, providers, has())).toEqual({ provider: "ollama", model: "gemma" });
});

test("auto picks the first installed agent CLI; capture gets the small claude model", () => {
  expect(resolveChoice("search", { provider: "auto", model: "" }, providers, has("claude", "opencode"))).toEqual({ provider: "claude", model: "" });
  expect(resolveChoice("capture", { provider: "auto", model: "" }, providers, has("claude"))).toEqual({ provider: "claude", model: "haiku" });
  expect(resolveChoice("capture", { provider: "auto", model: "" }, providers, has("opencode"))).toEqual({ provider: "opencode", model: "" });
  expect(resolveChoice("search", { provider: "auto", model: "x/y" }, providers, has("opencode"))).toEqual({ provider: "opencode", model: "x/y" });
});

test("auto with nothing installed, or for embeddings, resolves to null", () => {
  expect(resolveChoice("search", { provider: "auto", model: "" }, providers, has())).toBeNull();
  expect(resolveChoice("embed", { provider: "auto", model: "" }, providers, has("claude"))).toBeNull();
});

test("a provider bin override is honoured", () => {
  const ps: ProviderConfig[] = [{ id: "claude", kind: "claude", bin: "/definitely/not/here/claude" }, { id: "opencode", kind: "opencode" }];
  expect(resolveChoice("search", { provider: "auto", model: "" }, ps, has("claude", "opencode"))).toEqual({ provider: "opencode", model: "" });
});
