import { homedir } from "os";
import { join } from "path";

export const now = () => new Date().toISOString().slice(0, 19) + "Z";

export const clip = (s: string, n: number) => {
  s = s.replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

// project names: [a-z0-9-]
export function slugName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

// memory keys: legacy lowercased + whitespace→"-"; also drop anything outside [a-z0-9._-]
export function slugKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
}

export function normTags(t: string[] | string | undefined): string[] {
  const arr = typeof t === "string" ? t.split(",") : t ?? [];
  return [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))];
}
