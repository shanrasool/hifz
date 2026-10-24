import { describe, expect, test } from "bun:test";
import { checkSecret, redact } from "../src/vault/secrets.ts";

const solanaKeypair = "[" + Array.from({ length: 64 }, (_, i) => (i * 37) % 256).join(",") + "]";
// fake values assembled at runtime so this file itself never trips secret scanners
const j = (...p: string[]) => p.join("");
const SECRETS: [string, string][] = [
  ["pem", "key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\nend"],
  ["openssh", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk"],
  ["aws access", j("AKIA", "IOSFODNN7EXAMPLE")],
  ["aws secret", j("aws_secret_access_key = ", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")],
  ["jwt", j("token eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U")],
  ["bearer", j("Authorization: Bearer ", "abcDEF1234567890ghijklmnop")],
  ["openai", j("sk-", "abcdefghijklmnopqrstuvwx1234")],
  ["openai proj", j("sk-proj-", "Ab12_cd34-EF56gh78IJ90kl")],
  ["anthropic", j("sk-ant-", "api03-abcdefghijklmnopqrstuvwxyz")],
  ["github", j("ghp_", "abcdefghijklmnopqrstuvwxyz0123456789")],
  ["github pat", j("github_pat_", "11ABCDEFG0123456789_abcdefghijk")],
  ["slack", j("xoxb-", "1234567890-abcdefghijkl")],
  ["slack webhook", j("https://hooks.slack.com/services/", "T000/B000/XXXX")],
  ["google", j("AIza", "SyA1234567890abcdefghijklmnopqrstuv")],
  ["stripe", j("sk_live_", "abcdefghijklmnop1234")],
  ["secretKey", j('{"secretKey": ', '"abc"}')],
  ["private key assignment", j("private_key: ", "deadbeef")],
  ["api key assignment", j("API_KEY=", "a1b2c3d4e5f6g7h8i9j0")],
  ["password assignment", j('password: "', 'correct-horse-battery-staple"')],
  ["solana keypair", `keypair.json is ${solanaKeypair}`],
  ["solana keypair spaced", solanaKeypair.replace(/,/g, ", ")],
  ["hex privkey", j("wallet key ", "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318")],
  ["hex 0x privkey", j("0x", "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318")],
  ["base58 privkey", j("4NwwCq6ZFnVfE2Cq9pTjr6ruCN7AJxW3UkR2pM2bdAF5", "fkdCrYbFfoYyRRTwVPiE9bFfTfh8B4FBhQAewk8wnNYi")],
  ["wif", j("5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4", "dZ1jvhTVqvbTLvyTJ")],
];
const CLEAN = [
  "Desktop perps move Imperial -> Phoenix (Wave U, spec first). Adopt privacy-wallet's Phoenix tooling too.",
  "We decided the secret sauce is caching; the token budget is 16k. Password reset flow lives in auth/.",
  "commit 99c19a2 and full sha 9fceb02d0ae598e95dc970b74767f19372d61af8 fixed it",
  "session 32ae4502-61e3-435c-b3af-fc5c00d48514 used uuid 123e4567-e89b-12d3-a456-426614174000",
  "program id So11111111111111111111111111111111111111112 and wallet 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  "sha256: 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  "array [1, 2, 3] and bytes [255, 0, 12]",
  "the private key must never be stored; use the keychain",
  "skip the sk- prefix discussion; Bearer auth is used",
  "https://example.com/path?q=1 and file:docs/adr/0015.md",
  "Use eyJ only as a prefix check",
  "-- BEGIN notes --",
];

describe("checkSecret", () => {
  for (const [name, text] of SECRETS) test(`flags ${name}`, () => expect(checkSecret(text)).not.toBeNull());
  for (const text of CLEAN) test(`passes: ${text.slice(0, 40)}`, () => expect(checkSecret(text)).toBeNull());
  test("returns a pattern name", () => expect(checkSecret(j("ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"))).toBe("github token"));
});

describe("redact", () => {
  test("removes every secret value", () => {
    for (const [name, text] of SECRETS) {
      const r = redact(text);
      expect(r, name).toContain("[REDACTED]");
      expect(checkSecret(r), name).toBeNull();
    }
  });
  test("keeps surrounding text and assignment keys", () => {
    expect(redact(j("use ghp_", "abcdefghijklmnopqrstuvwxyz0123456789 here"))).toBe("use [REDACTED] here");
    expect(redact(j("API_KEY=", "a1b2c3d4e5f6g7h8i9j0 next"))).toBe("API_KEY=[REDACTED] next");
    expect(redact(j("Authorization: Bearer ", "abcDEF1234567890ghijklmnop"))).toBe("Authorization: Bearer [REDACTED]");
    expect(redact(SECRETS[0]![1])).toBe("key:\n[REDACTED]\nend");
  });
  test("leaves clean text unchanged", () => { for (const t of CLEAN) expect(redact(t)).toBe(t); });
});
