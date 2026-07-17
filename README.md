# Total Recall

Persistent cross-session memory for Claude Code that **cannot hang your session**. *Get your memories back — without the trip to Rekall.*

Total Recall passively captures what happens in every Claude Code session — prompts, work summaries, files touched, commands, errors — and injects the relevant history back into your next session in that project. No daemon, no ports, no background services: every process it runs is ephemeral, so there is nothing to orphan, nothing to restart, and nothing that can wedge your editor.

## Why another memory tool?

Memory plugins that depend on a resident background worker share a failure mode: when the worker wedges, every hook in every session blocks on it, and on Windows a detached worker can squat its port until you reboot. Total Recall is designed so that failure is structurally unrepresentable:

| | Worker-based plugins (e.g. claude-mem) | Total Recall |
| --- | --- | --- |
| Hook frequency | every tool call + prompts + reads | 3 turn-level events, all `async: true` |
| Hook transport | HTTP to a daemon | append one JSON file to disk |
| Daemon / ports | resident worker + vector DB sidecars | **none** |
| Injection | synchronous hook → worker HTTP call | read of a pre-built local file, 1.5s watchdog |
| Runtime deps | Bun / Python / vector store | Node only (`better-sqlite3` optional) |
| Worst case when storage breaks | session stalls until reboot | memory pauses; session unaffected |

## How it works

```text
capture (async hooks, ~50ms, fire-and-forget)
  UserPromptSubmit / Stop / SessionEnd → ~/.recall/queue/<one file per event>

index (piggybacked on capture: lockfile + 20s self-deadline, no separate process)
  queue → archive/YYYY-MM.jsonl (durable source of truth)
        → recall.db (SQLite index, rebuildable at any time)
        → context/<project>.md (pre-built injection payload)

inject (the only synchronous hook)
  SessionStart → readFileSync(context/<project>.md) → additionalContext
                 internal watchdog exits 0 at 1500ms no matter what

search (on demand)                      enhance (optional)
  FTS5 → LIKE → JSONL-scan ladder         short-lived `claude -p` (Haiku) polish,
                                          hard tree-kill deadline, capped attempts
```

- **Storage ladder:** `better-sqlite3` (FTS5 full-text search) → built-in `node:sqlite` (LIKE search) → raw archive scan. Losing a rung degrades search quality, never capture.
- **Single writer:** an atomic lockfile serializes indexing. A hard-killed holder is detected by pid and taken over within ~2 seconds (60s age backstop covers pid reuse); a suspended pass that lost its lock sees its ownership token is gone and aborts.
- **Summaries:** extracted deterministically from session transcripts. Optionally, sessions that end or go idle get a one-shot Haiku polish — bounded to 3 attempts per session and 2 spawns per pass, so backlogs trickle rather than burst.

## Install

### Easiest: as a plugin (no terminal needed)

This repo is a Claude plugin marketplace. In **Claude Code**, run:

```text
/plugin marketplace add Thejjones/Total-Recall
/plugin install total-recall@Total-Recall
```

That installs everything in one step: capture hooks, session-start memory injection, the search skill, and the MCP tools. In **Claude Desktop**, use Settings → Plugins → Add marketplace with the same repo. Enterprise admins can approve the marketplace centrally and users install from the Plugins screen — no extensions, no commands.

### Manual: from a clone

Requires Node 22+ (which Claude Code already requires).

```bash
git clone https://github.com/Thejjones/Total-Recall.git total-recall
cd total-recall
npm install                  # optional but recommended: better-sqlite3 for FTS5 search
node src/cli.mjs install     # backs up ~/.claude/settings.json, registers 4 hooks
node src/cli.mjs doctor      # verify: expect all PASS
```

Do not combine both methods on one machine — the plugin and manual hooks would double-capture. (`uninstall` removes the manual hooks if you're switching.)

New sessions start capturing immediately. Memory injection begins with your **second** session in a project.

Optional extras:

- **Migrating from claude-mem:** `node src/cli.mjs migrate` imports your existing `~/.claude-mem/claude-mem.db` read-only (idempotent; claude-mem's files are never modified). Disable the claude-mem plugin afterwards to stop double-capture.
- **Search skill:** copy `skills/total-recall/` into `~/.claude/skills/` and edit the repo path inside so the model can search memory on demand.

To remove: `node src/cli.mjs uninstall` deletes exactly the hooks it added (any other hooks are untouched). Your data stays in `~/.recall`.

## Memory model

Three layers, coarsest to finest:

- **Facts** — durable, deduplicated statements that stay true ("uses pnpm, not npm"). Extracted conservatively by the summary-polish pass, or stored deliberately via `remember`. Project-scoped or global (global facts inject everywhere). Facts not re-confirmed in 90 days age out of injection automatically.
- **Session summaries** — request / outcome / learned / next-steps per session.
- **Turns** — per-turn activity: files touched, commands, errors, summaries.

All three are searchable; facts and the latest summaries lead the session-start injection.

## MCP server (Claude Desktop, Cursor, any MCP client)

`src/mcp-server.mjs` is a dependency-free stdio MCP server exposing `search_memory`, `get_context`, `remember`, `list_projects`, and `memory_status`. It is spawned on demand by the client and dies with it — no port, no daemon, same store as the hooks. This gives non-Claude-Code surfaces (Claude Desktop chat, Cursor, etc.) read/write access to the same per-person memory.

Claude Code (available in every project):

```bash
claude mcp add --scope user total-recall -- node "<path-to-repo>/src/mcp-server.mjs"
```

Claude Desktop — **one-click bundle** (for non-engineers): run `npm run pack`, which builds `dist/total-recall.mcpb`. Anyone can install it via Claude Desktop → Settings → Extensions → drag the file in. No Node install needed — Claude Desktop ships its own runtime, and the bundle has zero dependencies.

Claude Desktop — manual alternative, add to `claude_desktop_config.json` (Settings → Developer → Edit Config; use forward slashes or doubled backslashes on Windows):

```json
{
  "mcpServers": {
    "total-recall": {
      "command": "node",
      "args": ["<path-to-repo>/src/mcp-server.mjs"]
    }
  }
}
```

### Kiro (AWS IDE)

Kiro users share the same machine-local memory via MCP. Add to `~/.kiro/settings/mcp.json` (user-level, applies to all workspaces; Kiro hot-reloads on save):

```json
{
  "mcpServers": {
    "total-recall": {
      "command": "node",
      "args": ["<path-to-repo>/src/mcp-server.mjs"],
      "autoApprove": ["search_memory", "get_context", "list_projects", "memory_status"]
    }
  }
}
```

Use an absolute path to the script (avoids Windows `.cmd` shim issues). `autoApprove` covers the read-only tools; `remember` and `record_activity` stay prompt-approved by default — add them to the list once the team trusts the flow.

Kiro has no session hooks, so capture there is **instruction-driven**: copy `kiro/total-recall.md` from this repo into your workspace's `.kiro/steering/` directory. It tells Kiro's agent to check memory before non-trivial tasks and call `record_activity` when it finishes work — so Kiro sessions land in the same store Claude Code reads. Enterprise note: if your org enforces Kiro's MCP registry allowlist, the registry only accepts npm/PyPI/OCI-packaged servers or remote URLs — ask your admin to allowlist it (npm packaging available on request).

Caveats worth knowing:

- **Cowork:** remote Cowork sessions run in a cloud sandbox and cannot reach local stdio servers; local-mode Cowork sessions can. Regular Desktop chats always can.
- **Claude Code desktop app:** settings and hooks files are shared with the CLI, but there is a known upstream bug where hooks may not fire when Claude Code runs *inside the desktop app* on Windows — the MCP tools work regardless, so desktop-app users always have search/remember even if passive capture is spotty there.

## CLI

```text
search "query" [--project <slug>] [--limit N]   full-text search across all sessions
context [--project <slug>]                      preview what session-start injection will show
status | doctor                                 health, counts, hook + queue checks
viewer [--watch] [--no-open]                    generate + open the HTML dashboard
index                                           run one indexer pass now
rebuild                                         rebuild recall.db from the archives
migrate [--from <path>]                         import a claude-mem database
normalize                                       merge project rows split by drive-letter case (pre-v0.2 data)
remember "fact" [--global] [--project <slug>]   store a durable fact
install | uninstall                             manage hooks in ~/.claude/settings.json
```

## Dashboard

`node src/cli.mjs viewer` renders `~/.recall/viewer.html` — stats, health checks, a capture-activity chart, per-project table, and a filterable feed of recent memory — and opens it in your browser. It is a **static file with the data baked in**: no server, no port. `--watch` regenerates it every 5 seconds for a live view; Ctrl+C stops it, and the worst thing a killed watcher leaves behind is a stale HTML file.

## Config (`~/.recall/config.json`)

```json
{
  "enhance": true,
  "enhanceModel": "claude-haiku-4-5-20251001",
  "enhanceIdleMinutes": 30,
  "projectAliases": { "f--Projects-MyApp": ["legacy-project-name"] }
}
```

- `enhance: false` disables LLM summary polish entirely; deterministic capture keeps working.
- `enhanceIdleMinutes` polishes long-running sessions once they go quiet (0 disables the idle path).
- `projectAliases` folds legacy project names (e.g. from a claude-mem import) into a project's injected context.
- `RECALL_SKIP=1` in any process environment disables all hooks for that process tree.

## Failure modes (by design)

| Failure | Behavior |
| --- | --- |
| DB locked/corrupt, better-sqlite3 broken | events wait in the durable queue; search drops a ladder rung; session unaffected |
| Queue dir unwritable | capture exits 0; memory pauses |
| Indexer hard-killed mid-pass | queue survives; next hook detects the dead holder and takes over in ~2s |
| Machine sleeps mid-pass, lock taken over | woken pass sees its token is gone and aborts — never two writers |
| Enhancer hangs | tree-killed at its deadline; deterministic summary stands |
| Huge transcript | processed in 5MB slices across passes |
| Context file missing | session starts instantly, just without memory |
| Wedged ingestion | `doctor`/dashboard flag queue depth + oldest-item age loudly |

Every hook exits 0 unconditionally, opens no sockets, and is registered `async: true` (except injection, which reads one local file under a watchdog). There is no process that outlives its job.

## Data layout

Everything lives in `~/.recall/`: `archive/` (append-only JSONL, the source of truth), `recall.db` (rebuildable SQLite index), `context/` (per-project injection payloads), `queue/` (in-flight events), `logs/inject.log` (audit trail proving memory reached sessions). Delete the folder and Total Recall forgets everything; it never touches your projects.
