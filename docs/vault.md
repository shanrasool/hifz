# Vault format

`$HIFZ_HOME/vault/` is a git repository. One file per memory version.

```
vault/
  _global/                     project "*" (cross-project prefs, feedback)
    m4.md
  ghost-ai-pc/
    m195.md
    m7k2qd9x.md
  .gitattributes
```

## Ids

- Canonical id: `m` + lowercase base-36. Migrated legacy memories keep their number (`m195`). New memories get `m` + 7 random base-36 chars (`m7k2qd9x`). Regex: `^m[0-9a-z]{1,12}$`.
- Doc chunk ids (`c123`) are per-machine index ids, never stored in the vault.
- Project name `*` is stored in folder `_global`.

## File

```markdown
---
id: m195
project: ghost-ai-pc
area: perps
kind: decision
key: phoenix-perps-wave-u
status: active
tags: [perps, phoenix]
supersedes: m171
links: [m199, "file:ghost-ai/privacy-wallet/docs/adr/0015-phoenix-perps.md", "commit:99c19a2"]
source: {agent: claude, via: mcp, session: 32ae4502-61e3-435c-b3af-fc5c00d48514}
created: 2026-10-24T04:16:00Z
updated: 2026-10-24T04:16:00Z
---
Desktop perps move Imperial -> Phoenix (Wave U, spec first). Adopt privacy-wallet's Phoenix tooling too.
```

Frontmatter is a strict YAML subset written by hifz (scalars, flow lists `[a, b]`, one-level flow maps `{k: v}`); the parser must accept hand edits in that subset, quoted strings, and block lists (`- a`).

- `kind`: decision | fact | status | todo | preference | feedback | reference
- `status`: active | superseded | done | deleted
- Superseding never deletes: the old file stays with `status: superseded`; the new file carries `supersedes: <old id>`.
- `links` entries: memory id, `file:<path relative to project root or WORK root>`, `commit:<sha>`, `session:<agent>:<id>`, `url:<...>`.

## Git

Every write is one commit: `hifz: <op> <id> <kind>:<key>` (op = write | supersede | close | edit | import). Author `hifz <hifz@localhost>`. A dirty working tree from hand edits is detected by the watcher, re-indexed, and committed as `hifz: edit <ids>`.

## Rebuild

`hifz reindex --full` drops `index.db` memory tables and reloads every vault file. The vault alone must be sufficient to reconstruct all memory state.
