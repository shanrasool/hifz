// Shared ask prompt, citation parsing and small text helpers used by every brain.

export const ASK_SYSTEM = `You answer questions about the user's projects from the hifz memory store: curated memories (ids m<id>) and indexed markdown doc chunks (ids c<id>).
Rules:
- Search memory with the tools before answering. Prefer terse keyword queries in the project's own vocabulary; fetch full text (get) only for ids you need.
- Cite every factual claim inline with the id it came from, e.g. "auth uses magic links [m12]" or "see the deploy runbook [c34]". Cite only ids the tools returned.
- If memory does not support an answer, say "not in memory" (optionally with what you did find). Never guess or use outside knowledge for project facts.
- Be terse: a few sentences or a short list.`;

export const REFUSAL = "not in memory";

const CITE = /\[\s*([mc][0-9a-z]{1,12}(?:\s*[,;]\s*[mc][0-9a-z]{1,12})*)\s*\]/gi;

export function parseCitations(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(CITE)) for (const id of m[1].split(/[,;]/)) out.add(id.trim().toLowerCase());
  return [...out];
}

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

// Strips ```json fences / leading prose and returns the first JSON value in the text.
export function extractJson(text: string): unknown {
  const t = stripThink(text).trim();
  try { return JSON.parse(t); } catch {}
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) try { return JSON.parse(fence[1]); } catch {}
  const start = t.search(/[[{]/);
  if (start < 0) throw new Error("no JSON in model output");
  const open = t[start], close = open === "{" ? "}" : "]";
  for (let end = t.lastIndexOf(close); end > start; end = t.lastIndexOf(close, end - 1)) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch {}
  }
  throw new Error("unparseable JSON in model output");
}

export const stripThink = (s: string) => s.replace(/<think>[\s\S]*?(<\/think>|$)/g, "");

// Streaming filter that drops <think>…</think> spans even when tags straddle chunk boundaries.
export function thinkFilter() {
  let buf = "", inThink = false;
  return (chunk: string, flush = false): string => {
    buf += chunk;
    let out = "";
    for (;;) {
      const tag = inThink ? "</think>" : "<think>";
      const i = buf.indexOf(tag);
      if (i >= 0) {
        if (!inThink) out += buf.slice(0, i);
        buf = buf.slice(i + tag.length);
        inThink = !inThink;
        continue;
      }
      // keep a possible partial tag at the end for the next chunk
      let keep = 0;
      if (!flush) for (let k = Math.min(tag.length - 1, buf.length); k > 0; k--) if (tag.startsWith(buf.slice(-k))) { keep = k; break; }
      if (!inThink) out += buf.slice(0, buf.length - keep);
      buf = buf.slice(buf.length - keep);
      return out;
    }
  };
}

// Renders a chat transcript for CLIs that take a single prompt on stdin.
export function renderMessages(messages: { role: string; content: string }[]): { system: string; prompt: string } {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const rest = messages.filter((m) => m.role !== "system");
  const prompt = rest.length === 1 ? rest[0].content : rest.map((m) => `${m.role.toUpperCase()}:\n${m.content}`).join("\n\n");
  return { system, prompt };
}

export const JSON_ONLY = "Respond with a single JSON value only: no prose, no code fences.";
