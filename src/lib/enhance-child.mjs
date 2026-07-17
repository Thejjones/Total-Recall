// Detached enhancement worker. Lives for ONE summarization, then exits.
// The kill deadline is authoritative: the claude subprocess is spawned async
// and tree-killed (taskkill /T /F on Windows) when the timer fires, so neither
// this process nor its children can outlive KILL_MS + a small grace period.
import { spawn, spawnSync } from 'node:child_process';
import { openStore } from './store.mjs';
import { writeQueueEvent, loadConfig } from './paths.mjs';

const KILL_MS = Number(process.env.RECALL_ENHANCE_KILL_MS || 90_000);
const IS_WIN = process.platform === 'win32';

function treeKill(child) {
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* not a group leader */ }
      child.kill('SIGKILL');
    }
  } catch { /* already gone */ }
}

// absolute lifetime cap for this process itself (NOT unref'ed)
setTimeout(() => process.exit(1), KILL_MS + 15_000);

const sessionId = process.argv[2];
if (!sessionId) process.exit(0);

try {
  const cfg = loadConfig();
  const store = openStore();
  const rows = store.engine === 'jsonl' ? [] : turnsForSession(store, sessionId);
  const originalRequest = requestForSession(store, sessionId, rows[0]?.project);
  store.close();
  if (!rows.length) process.exit(0);

  const material = rows.map((r) =>
    `- [${r.ts}] ${r.summary || ''}${r.files_modified ? ` (modified: ${r.files_modified})` : ''}${r.errors ? ` (errors: ${r.errors})` : ''}`
  ).join('\n').slice(0, 12_000);

  const prompt = [
    'Summarize this coding session for future reference. Reply with ONLY a JSON object, no markdown fence, with keys:',
    '"completed" (what got done, 2-3 sentences),',
    '"learned" (non-obvious facts/decisions worth remembering, 1-3 sentences or empty string),',
    '"next_steps" (open work, 1-2 sentences or empty string),',
    '"facts" (array of 0-3 strings: DURABLE project facts that will still be true and useful in 3 months,',
    'e.g. "Uses pnpm, not npm" or "Staging deploys from the develop branch".',
    'STRICT rules for facts: no session events ("fixed the bug"), no temporary state ("tests currently failing"),',
    'no restating the request, no speculation. If nothing qualifies, return []. An empty array is the correct',
    'answer for most sessions — junk facts are worse than no facts.).',
    '',
    originalRequest ? `The user's request was: ${originalRequest}` : '',
    'Session activity log:',
    material,
  ].filter(Boolean).join('\n');

  const bin = process.env.RECALL_CLAUDE_BIN || (IS_WIN ? 'claude.cmd' : 'claude');
  const out = await runBounded(bin, ['-p', '--model', cfg.enhanceModel || 'claude-haiku-4-5-20251001'], prompt, KILL_MS);

  const match = String(out || '').match(/\{[\s\S]*\}/);
  if (!match) process.exit(0);
  const parsed = JSON.parse(match[0]);
  const clean = (v) => String(v || '').slice(0, 1500);

  // route through the queue like every other write — single writer stays single
  writeQueueEvent({
    kind: 'enhanced-summary',
    ts: new Date().toISOString(),
    sessionId,
    project: rows[0].project,
    // no `request`: the user's actual first prompt is ground truth and the
    // enhancer must never overwrite it
    payload: {
      completed: clean(parsed.completed),
      learned: clean(parsed.learned),
      nextSteps: clean(parsed.next_steps),
    },
  });
  // durable facts ride the same queue; upsertFact's similarity check absorbs
  // repeats across sessions (capped at 3 per session by the prompt AND here)
  if (Array.isArray(parsed.facts)) {
    for (const f of parsed.facts.slice(0, 3)) {
      if (typeof f !== 'string') continue; // objects/nulls stringify into junk
      const text = clean(f).slice(0, 500);
      if (text.trim().length >= 8) {
        writeQueueEvent({
          kind: 'fact',
          ts: new Date().toISOString(),
          sessionId,
          project: rows[0].project,
          payload: { text, scope: 'project', source: 'enhancer' },
        });
      }
    }
  }
  // nudge a pass so the polish lands without waiting for the next hook
  const { runIndexerPass } = await import('./indexer.mjs');
  await runIndexerPass({ deadlineMs: 10_000 });
} catch {
  // enhancement is disposable; failure leaves the deterministic summary standing
}
process.exit(0);

// prompt goes via stdin — never as a shell-parsed argument (newlines + cmd.exe
// do not mix). Resolves with stdout, or null on timeout/error after tree-kill.
function runBounded(bin, args, stdinText, ms) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, {
        shell: IS_WIN, // claude is a .cmd shim on Windows
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        // The nested claude session fires this machine's hooks too. RECALL_SKIP
        // makes them no-ops so the enhancer can never trigger itself (the
        // feedback loop found in live verification 2026-07-12).
        env: { ...process.env, RECALL_SKIP: '1' },
      });
    } catch {
      resolvePromise(null);
      return;
    }
    const chunks = [];
    let done = false;
    const finish = (val) => { if (!done) { done = true; clearTimeout(killer); resolvePromise(val); } };
    const killer = setTimeout(() => { treeKill(child); finish(null); }, ms);
    child.on('error', () => finish(null));
    child.stdout.on('data', (c) => chunks.push(c));
    child.on('close', () => finish(Buffer.concat(chunks).toString('utf8')));
    try { child.stdin.write(stdinText); child.stdin.end(); } catch { /* child died early */ }
  });
}

function requestForSession(store, sid, project) {
  try {
    if (!project) return '';
    const { summaries } = store.getRecentForProject(project, { turns: 0, summaries: 10 });
    const row = summaries.find((s) => s.session_id === sid);
    return String(row?.request || '').slice(0, 600);
  } catch {
    return '';
  }
}

function turnsForSession(store, sid) {
  try {
    return store.turnsForSession(sid, 20);
  } catch {
    return [];
  }
}
