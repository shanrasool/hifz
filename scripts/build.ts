#!/usr/bin/env bun
// Single-file hifz binaries for every OS: bun scripts/build.ts [target...]  (default: all; "host" = this machine)
// Output: dist/hifz-<os>-<arch>[.exe] + dist/SHA256SUMS
import { createHash } from "crypto";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const ALL = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64"] as const;
const host = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
const hostOnly = process.argv.slice(2).includes("host");
const want = process.argv.slice(2).map((t) => (t === "host" ? host : t));
const targets = want.length ? want : [...ALL];

mkdirSync(join(ROOT, "dist"), { recursive: true });
const sums: string[] = [];
for (const t of targets) {
  if (!(ALL as readonly string[]).includes(t)) throw new Error(`unknown target ${t} (one of ${ALL.join(", ")}, host)`);
  const out = join(ROOT, "dist", `hifz-${t}${t.startsWith("windows") ? ".exe" : ""}`);
  // linux x64 uses the baseline build: runs on CPUs without AVX2 (older laptops, some VMs)
  const target = `bun-${t}${t === "linux-x64" || t === "windows-x64" ? "-baseline" : ""}`;
  // "host" compiles with the running bun itself: no runtime download (bun 1.2's cross-compile cache breaks on Windows runners)
  const args = ["build", "--compile", "--minify", ...(hostOnly && t === host ? [] : [`--target=${target}`]),
    join(ROOT, "packages/cli/src/main.ts"), "--outfile", out];
  console.log(`· ${t}`);
  const r = Bun.spawnSync(["bun", ...args], { stdout: "inherit", stderr: "inherit", cwd: ROOT });
  if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
  sums.push(`${createHash("sha256").update(readFileSync(out)).digest("hex")}  ${out.split(/[\\/]/).pop()}`);
}
writeFileSync(join(ROOT, "dist", "SHA256SUMS"), sums.join("\n") + "\n");
console.log(sums.join("\n"));
