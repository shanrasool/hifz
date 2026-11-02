import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { DEFAULT_SKIP_DIRS, loadConfig } from "../src/config.ts";
import { HifzError } from "../src/types.ts";
import { rm, tmp } from "./core-helpers.ts";

const dirs: string[] = [];
const home = () => { const d = tmp("hifz-cfg-"); dirs.push(d); return d; };
afterAll(() => dirs.forEach(rm));

describe("loadConfig", () => {
  test("defaults when no config.toml", () => {
    const h = home();
    const c = loadConfig(h);
    expect(c.home).toBe(h);
    expect(c.discovery).toEqual({ auto: true, roots: [], markers: [".git"] });
    expect(c.skipDirs).toEqual(DEFAULT_SKIP_DIRS);
    expect(c.skipDirs).toContain("node_modules");
    expect(c.daemon.port).toBe(4848);
    expect(c.models.embed).toEqual({ provider: "builtin", model: "minishlab/potion-retrieval-32M" });
    expect(c.models.search).toEqual({ provider: "auto", model: "" });
    expect(c.models.capture).toEqual({ provider: "auto", model: "" });
    expect(c.providers.map((p) => p.id)).toEqual(["claude", "opencode", "ollama"]);
    expect(c.providers[2]).toMatchObject({ kind: "openai-compatible", baseURL: "http://127.0.0.1:11434/v1" });
    expect(c.delegation).toEqual({ maxDepth: 2, defaultMode: "default", autoRequiresApproval: true, allow: [] });
    expect(c.capture).toEqual({ enabled: true, minChars: 400 });
  });

  test("HIFZ_HOME env and ~ expansion of home", () => {
    const h = home(), prev = process.env.HIFZ_HOME;
    process.env.HIFZ_HOME = h;
    try { expect(loadConfig().home).toBe(h); } finally { if (prev === undefined) delete process.env.HIFZ_HOME; else process.env.HIFZ_HOME = prev; }
    expect(loadConfig("~/x-hifz-never-created").home).toBe(join(homedir(), "x-hifz-never-created"));
  });

  test("deep merge, arrays replace, providers merge by id, ~ expanded", () => {
    const h = home();
    writeFileSync(join(h, "config.toml"), `
skipDirs = ["node_modules"]
[discovery]
roots = ["~/work", "/abs"]
[daemon]
port = 5000
[models.capture]
model = "qwen3:4b"
[projects.web]
path = "~/code/web"
exclude = ["old/**"]
[[providers]]
id = "ollama"
baseURL = "http://gpu:11434/v1"
[[providers]]
id = "minicpm"
kind = "openai-compatible"
baseURL = "http://127.0.0.1:8080/v1"
[[delegation.allow]]
from = "claude"
to = "codex"
mode = "plan"
`);
    const c = loadConfig(h);
    expect(c.skipDirs).toEqual(["node_modules"]);
    expect(c.discovery).toEqual({ auto: true, roots: [join(homedir(), "work"), "/abs"], markers: [".git"] });
    expect(c.daemon.port).toBe(5000);
    expect(c.models.capture).toEqual({ provider: "auto", model: "qwen3:4b" }); // deep merge keeps the default provider
    expect(c.models.search.provider).toBe("auto");
    expect(c.projects.web).toEqual({ path: join(homedir(), "code/web"), exclude: ["old/**"] });
    expect(c.providers.map((p) => p.id)).toEqual(["claude", "opencode", "ollama", "minicpm"]);
    expect(c.providers[2]).toMatchObject({ kind: "openai-compatible", baseURL: "http://gpu:11434/v1", label: "Ollama" });
    expect(c.delegation.allow).toEqual([{ from: "claude", to: "codex", mode: "plan" }]);
    expect(c.delegation.maxDepth).toBe(2);
  });

  test("bad toml and bad values throw HifzError", () => {
    const h = home();
    writeFileSync(join(h, "config.toml"), "[daemon\nport = ");
    expect(() => loadConfig(h)).toThrow(HifzError);
    writeFileSync(join(h, "config.toml"), "[daemon]\nport = 99999\n");
    expect(() => loadConfig(h)).toThrow(/port/);
    writeFileSync(join(h, "config.toml"), "[projects.x]\ndocGlobs = []\n");
    expect(() => loadConfig(h)).toThrow(/path/);
  });

  test("docs/config.example.toml parses and keeps every default provider", () => {
    const h = home();
    copyFileSync(join(import.meta.dir, "../../../docs/config.example.toml"), join(h, "config.toml"));
    const c = loadConfig(h);
    expect(c.providers.map((p) => p.id)).toEqual(["claude", "opencode", "ollama", "minicpm"]);
    expect(c.providers.find((p) => p.id === "minicpm")!.baseURL).toBe("http://127.0.0.1:8080/v1");
    expect(c.projects["space-game"].path).toBe(join(homedir(), "Documents/work/space game"));
    expect(c.skipDirs).toEqual(DEFAULT_SKIP_DIRS);
    expect(c.delegation.allow[0]).toMatchObject({ from: "claude", to: "codex", sameProject: true });
  });
});
