// Secret detection: refuse at write time (checkSecret) and scrub text bound for cloud models (redact).
// Patterns use a named group `keep` for a prefix (e.g. `api_key=`) that redact() preserves.

interface SecretPattern {
  name: string;
  re: RegExp; // must be global
  allow?: (match: string, text: string, index: number) => boolean; // true = not a secret
}

const B58 = "1-9A-HJ-NP-Za-km-z";
// Hash/digest contexts where a 64-hex string is a checksum, not a key.
const HASH_CONTEXT = /(sha-?256|sha-?512|sha3|blake2?|keccak|digest|checksum|hash|hashes|integrity|commit|tx(id)?|signature|sig)\W{0,4}$/i;

export const SECRET_PATTERNS: SecretPattern[] = [
  { name: "pem private block", re: /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?(?:-----END \1-----|$)/g },
  { name: "aws access key", re: /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/g },
  { name: "aws secret key", re: /(?<keep>aws_?secret_?(?:access_?)?key["']?\s*[:=]\s*["']?)[A-Za-z0-9/+=]{40}/gi },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { name: "bearer token", re: /(?<keep>\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi },
  { name: "anthropic key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "openai key", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { name: "github token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { name: "slack token", re: /\bxox[abposre]-[A-Za-z0-9-]{10,}/g },
  { name: "slack webhook", re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g },
  { name: "google api key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "stripe key", re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { name: "secretKey field", re: /(?<keep>"secretKey"\s*:\s*)(?!\[REDACTED\])(?:"[^"]*"|\[[^\]]*\])/g },
  { name: "private key assignment", re: /(?<keep>private[_ -]?key["']?\s*[:=]\s*)(?!\[REDACTED\])["']?[^\s"',;]+["']?/gi },
  {
    name: "credential assignment",
    re: /(?<keep>\b(?:api[_-]?key|api[_-]?secret|client[_-]?secret|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|password|passwd|token|secret)["']?\s*[:=]\s*["']?)[A-Za-z0-9_\-/+=.]{16,}/gi,
  },
  { name: "solana keypair array", re: /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*,?\s*\]/g },
  {
    name: "hex private key",
    re: /\b(?:0x)?[0-9a-fA-F]{64}(?:[0-9a-fA-F]{64})?\b/g,
    allow: (m, text, i) => !m.startsWith("0x") && HASH_CONTEXT.test(text.slice(Math.max(0, i - 24), i)),
  },
  { name: "base58 private key", re: new RegExp(`(?<![${B58}])[${B58}]{85,90}(?![${B58}])`, "g") },
  { name: "wif private key", re: new RegExp(`(?<![${B58}])[5KL][${B58}]{50,51}(?![${B58}])`, "g") },
];

function* findSecrets(text: string) {
  for (const p of SECRET_PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of text.matchAll(p.re)) {
      if (p.allow?.(m[0], text, m.index!)) continue;
      yield { pattern: p, match: m };
    }
  }
}

// Returns the name of the first secret-looking pattern found, or null.
export function checkSecret(text: string): string | null {
  for (const { pattern } of findSecrets(text)) return pattern.name;
  return null;
}

export function redact(text: string): string {
  let out = text;
  for (const p of SECRET_PATTERNS) {
    out = out.replace(p.re, (...args) => {
      const m = args[0] as string;
      const index = args.find((a, i) => i > 0 && typeof a === "number") as number;
      const groups = args[args.length - 1];
      if (p.allow?.(m, out, index)) return m;
      const keep = groups && typeof groups === "object" ? (groups.keep ?? "") : "";
      return keep + "[REDACTED]";
    });
  }
  return out;
}
