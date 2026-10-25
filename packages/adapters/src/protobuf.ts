// Minimal schemaless protobuf wire-format reader (enough to pull strings / sub-messages out of Antigravity steps).
export type PbValue = number | Uint8Array;
export type PbMsg = Map<number, PbValue[]>;

function varint(b: Uint8Array, i: number): [number, number] {
  let r = 0, s = 0;
  for (;;) {
    if (i >= b.length) throw new Error("truncated varint");
    const x = b[i++];
    r += (x & 0x7f) * 2 ** s;
    s += 7;
    if (x < 0x80) return [r, i];
    if (s > 63) throw new Error("bad varint");
  }
}

/** Decode one message level; null when the bytes are not a well-formed message. */
export function pbDecode(b: Uint8Array): PbMsg | null {
  const m: PbMsg = new Map();
  let i = 0;
  try {
    while (i < b.length) {
      let tag: number;
      [tag, i] = varint(b, i);
      const f = Math.floor(tag / 8), wt = tag & 7;
      if (f === 0) return null;
      let v: PbValue;
      if (wt === 0) [v, i] = varint(b, i);
      else if (wt === 1) { v = b.subarray(i, i + 8); i += 8; }
      else if (wt === 5) { v = b.subarray(i, i + 4); i += 4; }
      else if (wt === 2) { let n: number; [n, i] = varint(b, i); if (i + n > b.length) return null; v = b.subarray(i, i + n); i += n; }
      else return null;
      if (i > b.length) return null;
      (m.get(f) ?? m.set(f, []).get(f)!).push(v);
    }
  } catch { return null; }
  return m;
}

const dec = new TextDecoder("utf-8", { fatal: true });
export function pbString(v: PbValue | undefined): string | undefined {
  if (!(v instanceof Uint8Array)) return undefined;
  try { return dec.decode(v); } catch { return undefined; }
}

/** Follow a field path through nested messages (first occurrence at each level). */
export function pbGet(m: PbMsg | null, ...path: number[]): PbValue | undefined {
  let cur: PbValue | undefined;
  let msg = m;
  for (let k = 0; k < path.length; k++) {
    cur = msg?.get(path[k])?.[0];
    if (k < path.length - 1) msg = cur instanceof Uint8Array ? pbDecode(cur) : null;
  }
  return cur;
}
export const pbStr = (m: PbMsg | null, ...path: number[]) => pbString(pbGet(m, ...path));
export const pbMsg = (m: PbMsg | null, ...path: number[]) => { const v = pbGet(m, ...path); return v instanceof Uint8Array ? pbDecode(v) : null; };
export const pbAll = (m: PbMsg | null, f: number) => (m?.get(f) ?? []).filter((v): v is Uint8Array => v instanceof Uint8Array).map(pbDecode).filter((x): x is PbMsg => !!x);

/** google.protobuf.Timestamp {1: seconds, 2: nanos} → ms */
export function pbTime(m: PbMsg | null): number | undefined {
  const s = m?.get(1)?.[0];
  if (typeof s !== "number") return undefined;
  const n = m?.get(2)?.[0];
  return s * 1000 + (typeof n === "number" ? Math.floor(n / 1e6) : 0);
}

// ---------- encoder (test fixtures only) ----------
const encVarint = (n: number): number[] => { const o: number[] = []; while (n >= 0x80) { o.push((n % 0x80) | 0x80); n = Math.floor(n / 0x80); } o.push(n); return o; };
export type PbField = [number, number | string | Uint8Array | PbField[]];
export function pbEncode(fields: PbField[]): Uint8Array {
  const out: number[] = [];
  for (const [f, v] of fields) {
    if (typeof v === "number") { out.push(...encVarint(f * 8), ...encVarint(v)); continue; }
    const bytes = typeof v === "string" ? new TextEncoder().encode(v) : v instanceof Uint8Array ? v : pbEncode(v);
    out.push(...encVarint(f * 8 + 2), ...encVarint(bytes.length), ...bytes);
  }
  return new Uint8Array(out);
}
