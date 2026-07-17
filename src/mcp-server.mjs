#!/usr/bin/env node
// Total Recall MCP server — stdio transport, zero dependencies.
// Spawned on demand by the MCP client (Claude Desktop, Claude Code, Cursor…),
// speaks newline-delimited JSON-RPC, and dies with the client: no daemon,
// no port, nothing to orphan. Read side hits the same store as the CLI;
// writes go through the same queue + indexer path as every other event.
import { createInterface } from 'node:readline';
import { openStore } from './lib/store.mjs';
import { writeQueueEvent, projectSlug, ensureDirs, loadConfig } from './lib/paths.mjs';
import { runIndexerPass } from './lib/indexer.mjs';
import { buildContextMarkdown, legacyProjectNames } from './lib/context.mjs';

const SERVER_INFO = { name: 'total-recall', version: '0.3.0' };
const PROTOCOL_FALLBACK = '2025-11-25';

// If the client spawned us inside a project that has memory, that's the
// default scope; otherwise (Claude Desktop spawns from an app dir) global.
function defaultProject() {
  try {
    const slug = projectSlug(process.cwd());
    const store = openStore();
    const { turns } = store.getRecentForProject(slug, { turns: 1, summaries: 0 });
    store.close();
    return turns.length ? slug : null;
  } catch {
    return null;
  }
}

const TOOLS = [
  {
    name: 'search_memory',
    description: 'Full-text search across all captured Claude Code sessions (prompts, work summaries, durable facts). Use keywords, not questions. Returns newest-first matches with project and timestamp.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'keyword terms, e.g. "login timeout auth"' },
        project: { type: 'string', description: 'optional project slug to scope to (see list_projects)' },
        limit: { type: 'number', description: 'max results, default 20' },
      },
    },
  },
  {
    name: 'get_context',
    description: 'Get the memory briefing for a project: durable facts, last session summary, and recent activity — the same context Claude Code sessions receive at startup. Call list_projects first if you do not know the slug.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'project slug; omit to use the current working directory’s project if it has memory' },
      },
    },
  },
  {
    name: 'remember',
    description: 'Store a durable fact in memory. Use for things that will still be true and useful months from now (conventions, decisions, preferences) — not session events. scope "global" makes it apply to every project (user preferences); "project" ties it to one codebase.',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'the fact, one sentence' },
        scope: { type: 'string', enum: ['project', 'global'], description: 'default: project when a project is known, else global' },
        project: { type: 'string', description: 'project slug for scope=project' },
      },
    },
  },
  {
    name: 'record_activity',
    description: 'Log completed work into memory so future sessions (in any tool) can recall it. Call this after finishing a meaningful task in environments without automatic capture (Kiro, Cursor, Claude Desktop). One call per completed task — summarize what was done, not every step.',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: {
        summary: { type: 'string', description: 'what got done and any key decisions, 1-3 sentences' },
        request: { type: 'string', description: 'what the user originally asked for (helps future recall), 1 sentence' },
        project: { type: 'string', description: 'project slug; omit to use the current working directory’s project' },
        files_modified: { type: 'array', items: { type: 'string' }, description: 'files created or changed' },
        session_id: { type: 'string', description: 'stable id to group related calls; omit to group by tool+day' },
      },
    },
  },
  {
    name: 'list_projects',
    description: 'List projects that have memory, with activity counts and last-active times. Use to find the right project slug.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_status',
    description: 'Health and size of the memory store (counts, engine, queue).',
    inputSchema: { type: 'object', properties: {} },
  },
];

class UnknownToolError extends Error {}

// untrusted tool input becomes a filename downstream — same strip as ingest
const sanitizeProject = (p) => (p ? String(p).replace(/[^a-zA-Z0-9-]/g, '-') : undefined);

async function callTool(name, args = {}) {
  ensureDirs();
  const known = new Set(['search_memory', 'get_context', 'remember', 'record_activity', 'list_projects', 'memory_status']);
  if (!known.has(name)) throw new UnknownToolError(`unknown tool: ${name}`);
  const store = openStore();
  try {
    if (name === 'search_memory') {
      const results = store.search(String(args.query || ''), {
        project: sanitizeProject(args.project),
        limit: Math.min(Number(args.limit) || 20, 50),
      });
      if (!results.length) return `No matches for "${args.query}".`;
      return results.map((r) => `[${String(r.ts).slice(0, 16)}] (${r.kind}) ${r.project}\n  ${r.snippet}`).join('\n');
    }
    if (name === 'get_context') {
      const project = sanitizeProject(args.project) || defaultProject();
      if (!project) return 'No project specified and the current directory has no memory. Call list_projects to see available slugs.';
      const aliases = loadConfig().projectAliases || {};
      const text = buildContextMarkdown(store, project, [...legacyProjectNames(process.cwd()), ...(aliases[project] || [])]);
      return text || `(no memory yet for project ${project})`;
    }
    if (name === 'remember') {
      const text = String(args.text || '').trim();
      if (text.length < 8) return 'Fact too short — give one complete sentence.';
      const project = sanitizeProject(args.project) || defaultProject();
      const scope = args.scope === 'global' || (!args.scope && !project) ? 'global' : 'project';
      if (scope === 'project' && !project) return 'scope=project needs a project slug (see list_projects), or use scope=global.';
      writeQueueEvent({
        kind: 'fact',
        ts: new Date().toISOString(),
        sessionId: 'mcp',
        project: scope === 'global' ? '' : project,
        payload: { text, scope, source: 'manual' },
      });
      const res = await runIndexerPass({ deadlineMs: 8000 });
      const target = scope === 'global' ? 'global' : `project ${project}`;
      return res.skipped
        ? `Queued (${target}): ${text} — another indexer pass is active; it will land within moments.`
        : `Remembered (${target}): ${text}`;
    }
    if (name === 'record_activity') {
      const summary = String(args.summary || '').trim().slice(0, 2000);
      if (summary.length < 12) return 'Summary too short — describe what was actually done.';
      const project = sanitizeProject(args.project) || defaultProject() || sanitizeProject(projectSlug(process.cwd()));
      // group same-day external-tool work into one session unless caller manages ids
      const sessionId = String(args.session_id || `ext-${new Date().toISOString().slice(0, 10)}-${project}`).slice(0, 120);
      const ts = new Date().toISOString();
      const request = String(args.request || '').trim().slice(0, 1000);
      if (request) {
        writeQueueEvent({ kind: 'prompt', ts, sessionId, project, payload: { prompt: request } });
      }
      writeQueueEvent({
        kind: 'stop',
        ts,
        sessionId,
        project,
        payload: {
          last_assistant_message: summary,
          // no transcript_path — external tools declare their files instead
          files_modified: Array.isArray(args.files_modified) ? args.files_modified : undefined,
        },
      });
      const res = await runIndexerPass({ deadlineMs: 8000 });
      return `${res.skipped ? 'Queued' : 'Recorded'} to project ${project} (session ${sessionId}).`;
    }
    if (name === 'list_projects') {
      const rows = store.projectsOverview(25);
      if (!rows.length) return 'No projects have memory yet.';
      return rows.map((p) => `${p.project} — ${p.turns} turns, ${p.summaries} sessions, last active ${String(p.last_ts).slice(0, 16)}`).join('\n');
    }
    // memory_status
    const c = store.counts();
    return `engine=${store.engine} prompts=${c.prompts} turns=${c.turns} sessions=${c.summaries} facts=${c.facts}`;
  } finally {
    store.close();
  }
}

// --- JSON-RPC plumbing -----------------------------------------------------

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

const KNOWN_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const hasId = (id) => id !== undefined && id !== null;

const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return; // e.g. bare `null` (review C8)
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      if (!hasId(id)) return;
      const requested = params?.protocolVersion;
      reply(id, {
        // negotiate: echo only versions we know; otherwise offer our latest
        protocolVersion: KNOWN_PROTOCOLS.has(requested) ? requested : PROTOCOL_FALLBACK,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    } else if (String(method || '').startsWith('notifications/')) {
      // notifications: never respond
    } else if (method === 'ping') {
      if (hasId(id)) reply(id, {});
    } else if (method === 'tools/list') {
      if (hasId(id)) reply(id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      if (!hasId(id)) return;
      if (!params || typeof params.name !== 'string') {
        replyError(id, -32602, 'tools/call requires params.name');
        return;
      }
      try {
        const text = await callTool(params.name, params.arguments || {});
        reply(id, { content: [{ type: 'text', text }], isError: false });
      } catch (err) {
        if (err instanceof UnknownToolError) replyError(id, -32602, err.message);
        else reply(id, { content: [{ type: 'text', text: `error: ${err.message}` }], isError: true });
      }
    } else if (hasId(id)) {
      replyError(id, -32601, `method not found: ${method}`);
    }
  } catch (err) {
    if (hasId(id)) replyError(id, -32603, String(err.message || err));
  }
});
process.stdin.on('close', () => process.exit(0));
