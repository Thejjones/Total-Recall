# Total Recall memory (steering)

This workspace has persistent cross-session memory via the `total-recall` MCP server. It is shared with Claude Code on this machine — work done there is visible to you, and work you record is visible there.

## At the start of a task

Before non-trivial work, check memory so you don't redo or contradict past decisions:

- Call `get_context` for this project's briefing (durable facts, recent sessions).
- If the task touches something specific, also call `search_memory` with a few keywords (e.g. "auth timeout websocket" — keywords, not questions).

## When you finish a task

Call `record_activity` once with:

- `summary` — what got done and key decisions (1–3 sentences)
- `request` — what the user asked for (1 sentence)
- `files_modified` — files you created or changed

Do this once per completed task, not per step. Skip it for trivial answers.

## Durable knowledge

When you learn something that will still be true in months (build conventions, deploy rules, "uses pnpm not npm"), call `remember` with one sentence. Team preference-type facts that apply to every project take `scope: "global"`. Be conservative — no session events, no temporary state.
