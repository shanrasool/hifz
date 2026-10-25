// Minimal argv parser: `--name value`, `--name=value`, boolean `--flag` / `--no-flag`, `--` ends flags.
export class UsageError extends Error {}

export interface ArgSpec { str?: string[]; bool?: string[] }
export interface Parsed { _: string[]; flags: Record<string, string | boolean | undefined> }

export function parseArgs(argv: string[], spec: ArgSpec = {}): Parsed {
  const str = new Set(spec.str ?? []), bool = new Set([...(spec.bool ?? []), "help"]);
  const out: Parsed = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { out._.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { out.flags.help = true; continue; }
    if (!a.startsWith("--") || a.length === 2) { out._.push(a); continue; }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq > 0 ? eq : undefined);
    if (str.has(name)) {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      out.flags[name] = v;
    } else if (bool.has(name)) {
      if (eq > 0) throw new UsageError(`--${name} takes no value`);
      out.flags[name] = true;
    } else if (name.startsWith("no-") && bool.has(name.slice(3))) {
      out.flags[name.slice(3)] = false;
    } else throw new UsageError(`unknown flag --${name}`);
  }
  return out;
}

export const optStr = (p: Parsed, n: string) => (typeof p.flags[n] === "string" ? (p.flags[n] as string) : undefined);
export function optNum(p: Parsed, n: string): number | undefined {
  const v = optStr(p, n);
  if (v === undefined) return undefined;
  if (!Number.isFinite(+v)) throw new UsageError(`--${n} must be a number`);
  return +v;
}
