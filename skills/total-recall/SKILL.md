---
name: total-recall
description: Search Total Recall's persistent cross-session memory. Use when the user asks "did we already solve this?", "how did we do X last time?", "what were we working on?", or when past-session context would prevent redoing work. Also use to check open next-steps from earlier sessions.
---

# Total Recall memory search

Total Recall passively captures every Claude Code session (prompts, work summaries, files touched, commands, errors) into a local store at `~/.recall`. Relevant context from past sessions is injected automatically at session start; this skill is for digging deeper on demand.

## Searching

Run from the Total Recall repo (replace `<total-recall>` with wherever it is cloned):

```
node "<total-recall>/src/cli.mjs" search "<query terms>" [--project <slug>] [--limit 20]
```

- Query terms are keywords, not questions: `search "login timeout auth"` beats `search "how did we fix the login?"`.
- `--project` scopes to one project. Slugs are the cwd with every non-alphanumeric character replaced by `-` and the drive letter lowercased, e.g. `f--Projects-MyApp`. Omit it to search all projects.
- Results are `[timestamp] (kind) project` lines: `prompt` = something the user asked, `turn` = work done in one turn, `summary` = whole-session summary.

## Other useful commands

```
node "<total-recall>/src/cli.mjs" context [--project <slug>]   # what session-start injection would show
node "<total-recall>/src/cli.mjs" status                       # store health and row counts
```

## Notes

- Searches are local file/SQLite reads — fast, no network, no daemon. If the store is degraded the search silently falls back to a simpler engine; results may be less ranked but never error.
- Memories migrated from claude-mem appear with session ids prefixed `cm-`.
