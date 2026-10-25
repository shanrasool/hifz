import { randomBytes } from "crypto";

export const now = () => new Date().toISOString().slice(0, 19) + "Z";

// prefix + 8 base-36 chars, time-ordered-ish so ids sort by creation
export const rid = (prefix: string) =>
  prefix + Date.now().toString(36).slice(-5) + [...randomBytes(3)].map((b) => (b % 36).toString(36)).join("");
