// Agent rules block installed into each agent's global rules file (CLAUDE.md, AGENTS.md, GEMINI.md, ...).
// Generic, project-agnostic successor of the legacy `mem` block.
export const RULES_BEGIN = "<!-- hifz-begin -->";
export const RULES_END = "<!-- hifz-end -->";

export const RULES_TEXT = `## Memory (hifz MCP)
hifz = local memory shared by every coding agent on this machine. Project md files are the source of truth; hifz indexes them plus curated memories.
- Start: if no HIFZ brief is in context, call \`hifz_brief\`.
- Before reading md/docs to answer "what/why/where/status": \`hifz_search\` first (terse keywords, project vocab). \`hifz_get\` only the ids you need. Open the file only for exact edits or when hits are insufficient. Broad questions: \`hifz_ask\`.
- Cross-project facts: \`hifz_search\` with \`project=\`.
- Write with \`hifz_write\` when: a decision is made (+why), a status changes (kind=status, supersedes by key), a todo is found/finished (\`hifz_close\` done), a gotcha/rejected approach (kind=decision, body starts "REJECTED:"), a user preference/correction (kind=preference/feedback). Reuse an existing \`key\` to supersede, never duplicate. 1-3 terse sentences.
- Never store secrets/keys/tokens. Never write memory into repo md files or other memory dirs.`;

export const rulesBlock = () => `${RULES_BEGIN}\n${RULES_TEXT}\n${RULES_END}`;
