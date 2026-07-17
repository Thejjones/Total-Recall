// Builds the pre-computed per-project context markdown that the SessionStart
// hook injects. Runs inside the indexer pass, never on the session's clock.
import { basename } from 'node:path';

const MAX_CHARS = 7200; // ~1800 tokens

// claude-mem stored project names as basename-style slugs; expose the same so
// migrated memories keep matching after the switch.
export function legacyProjectNames(cwd) {
  const base = basename(String(cwd || ''));
  if (!base) return [];
  const lower = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return [...new Set([base, lower])].filter(Boolean);
}

export function buildContextMarkdown(store, project, legacyProjects = []) {
  const { turns, summaries } = store.getRecentForProject(project, { turns: 8, summaries: 3 }, legacyProjects);
  const facts = store.getFacts({ project });
  if (turns.length === 0 && summaries.length === 0 && facts.project.length === 0 && facts.global.length === 0) return '';

  const parts = [];
  parts.push(`# Total Recall: memory from previous sessions (project: ${project})`);
  parts.push('Context below was captured automatically from earlier Claude Code sessions in this project. Treat it as background knowledge, verify anything load-bearing before relying on it. Search deeper with the total-recall skill.');

  if (facts.project.length) {
    parts.push('\n## Project facts');
    for (const f of facts.project) parts.push(`- ${clip(f.text, 200)}`);
  }
  if (facts.global.length) {
    parts.push('\n## Global notes (apply everywhere)');
    for (const f of facts.global) parts.push(`- ${clip(f.text, 200)}`);
  }

  // defensive: skip content-free summary rows (pre-fix data can contain them)
  const substantive = summaries.filter((s) => [s.request, s.completed, s.learned, s.next_steps].some((v) => String(v || '').trim()));
  const [latest, ...older] = substantive;
  if (latest) {
    parts.push(`\n## Last session (${shortDate(latest.ts)})`);
    if (latest.request) parts.push(`**Request:** ${clip(latest.request, 500)}`);
    if (latest.completed) parts.push(`**Outcome:** ${clip(latest.completed, 900)}`);
    if (latest.learned) parts.push(`**Learned:** ${clip(latest.learned, 500)}`);
    if (latest.next_steps) parts.push(`**Next steps:** ${clip(latest.next_steps, 500)}`);
    if (latest.files) parts.push(`**Files:** ${clip(latest.files, 300)}`);
  }

  if (older.length) {
    parts.push('\n## Earlier sessions');
    for (const s of older) {
      const line = [s.request, s.completed].filter(Boolean).map((x) => clip(x, 180)).join(' → ');
      if (line) parts.push(`- ${shortDate(s.ts)}: ${line}`);
    }
  }

  if (turns.length) {
    parts.push('\n## Recent activity');
    for (const t of turns) {
      const bits = [clip(t.summary, 200)];
      if (t.files_modified) bits.push(`(modified: ${clip(t.files_modified, 120)})`);
      if (t.errors) bits.push(`(errors seen: ${clip(t.errors, 100)})`);
      const line = bits.filter(Boolean).join(' ');
      if (line.trim()) parts.push(`- ${shortDate(t.ts)}: ${line}`);
    }
  }

  let out = parts.join('\n');
  if (out.length > MAX_CHARS) out = out.slice(0, MAX_CHARS) + '\n…(truncated)';
  return out;
}

function clip(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function shortDate(ts) {
  return String(ts || '').slice(0, 10) || 'unknown';
}
