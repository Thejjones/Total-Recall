// The "compactor": a short-lived, lockfile-guarded pass that drains queue
// events into the archive + store and rebuilds per-project context files.
// Piggybacks on capture hooks — there is never a separate long-lived process.
import {
  mkdirSync, rmSync, readdirSync, unlinkSync, statSync, appendFileSync,
  writeFileSync, readFileSync, renameSync,
} from 'node:fs';
import { join } from 'node:path';
import { queueDir, archiveDir, contextDir, locksDir, readJsonSafe, ensureDirs, loadConfig, normalizeSlug } from './paths.mjs';
import { openStore, StoreBusyError, contentHash } from './store.mjs';
import { buildContextMarkdown, legacyProjectNames } from './context.mjs';
import { extractDelta } from './transcript.mjs';
import { maybeEnhance } from './enhance.mjs';

const LOCK_STALE_MS = 60_000;
const IDLE_SPAWN_CAP = 2; // enhancer children per pass; the rest wait for later passes

// EPERM means "exists but not ours to signal" — still alive. Only ESRCH (or
// an invalid pid) means gone. PID reuse can fake "alive"; the age threshold
// below remains the backstop for that case.
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function acquireLock() {
  const lock = join(locksDir(), 'indexer.lock');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lock); // atomic on all platforms
      // ownership record: token guards against suspended-pass takeover races,
      // pid lets the next hook detect a hard-killed holder immediately
      const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
      writeFileSync(join(lock, 'owner'), JSON.stringify({ pid: process.pid, token, ts: Date.now() }));
      return { dir: lock, token };
    } catch {
      try {
        const age = Date.now() - statSync(lock).mtimeMs;
        // fast path: holder was hard-killed (SIGKILL, crash, OOM) — its pid is
        // gone, so take over now instead of waiting out the stale window. The
        // 2s grace avoids stealing a lock whose owner file isn't written yet.
        const owner = readJsonSafe(join(lock, 'owner'));
        const holderDead = owner && Number.isInteger(owner.pid) && !processAlive(owner.pid);
        if (age > LOCK_STALE_MS || (holderDead && age > 2000)) {
          rmSync(lock, { recursive: true, force: true });
          continue; // retry after takeover
        }
      } catch { /* raced: lock vanished — retry */ continue; }
      return null;
    }
  }
  return null;
}

function stillOwns(lock) {
  try {
    const owner = JSON.parse(readFileSync(join(lock.dir, 'owner'), 'utf8'));
    return owner.token === lock.token;
  } catch {
    return false;
  }
}

export function archiveAppend(ev) {
  const month = String(ev.ts || new Date().toISOString()).slice(0, 7) || 'unknown';
  appendFileSync(join(archiveDir(), `${month}.jsonl`), JSON.stringify(ev) + '\n');
}

export function writeContextFile(project, text) {
  const finalPath = join(contextDir(), `${project}.md`);
  if (!text) {
    rmSync(finalPath, { force: true });
    return;
  }
  // write-then-rename so inject.mjs never reads a half-written file
  const tmp = finalPath + '.tmp';
  writeFileSync(tmp, text);
  renameSync(tmp, finalPath);
}

export function applyEvent(store, ev) {
  const { kind, ts, sessionId, payload = {} } = ev;
  // normalize at the ingest choke point: replaying pre-normalization archives
  // (rebuild) must not resurrect case-split project keys. The character strip
  // also kills path traversal — events arrive from CLI/MCP callers too, and
  // project becomes a context FILENAME downstream (review C14).
  const project = normalizeSlug(ev.project).replace(/[^a-zA-Z0-9-]/g, '-');
  if (sessionId && project) store.setState(`project:${sessionId}`, project);
  if (kind === 'prompt') {
    store.insertPrompt({ ts, sessionId, project, text: String(payload.prompt || '').slice(0, 10_000) });
    // first prompt of a session becomes the summary's "request"
    store.upsertSummary({ ts, sessionId, project, request: String(payload.prompt || '').slice(0, 1000) });
  } else if (kind === 'stop' || kind === 'end') {
    let delta = {
      toolCounts: {}, filesRead: [], filesModified: [], commands: [], errors: [], assistantTail: '', newOffset: 0,
    };
    if (payload.transcript_path) {
      const offsetKey = `offset:${payload.transcript_path}`;
      const from = Number(store.getState(offsetKey) || 0);
      delta = extractDelta(payload.transcript_path, from);
      if (delta.newOffset > from) store.setState(offsetKey, delta.newOffset);
    }
    // external recorders (record_activity from Kiro/Cursor/Desktop) have no
    // transcript — they declare touched files directly on the event
    if (Array.isArray(payload.files_modified)) {
      const declared = payload.files_modified.filter((f) => typeof f === 'string').map((f) => String(f).slice(0, 300)).slice(0, 50);
      delta.filesModified = [...new Set([...delta.filesModified, ...declared])];
    }
    const summaryText = String(payload.last_assistant_message || delta.assistantTail || '').slice(0, 2000);
    const hasContent = summaryText.trim()
      || Object.keys(delta.toolCounts).length
      || delta.filesModified.length || delta.filesRead.length;
    if (kind === 'stop' && hasContent) {
      store.insertTurn({
        ts, sessionId, project,
        summary: summaryText,
        toolsJson: JSON.stringify(delta.toolCounts),
        filesRead: delta.filesRead.join(', '),
        filesModified: delta.filesModified.join(', '),
        commands: delta.commands.join('\n'),
        errors: delta.errors.join('\n'),
        hash: contentHash('turn', sessionId, ts, summaryText),
      });
    }
    // a stop/end with nothing to say must not mint an empty summary row —
    // those render as blank "Last session" blocks in the injected context
    if (hasContent) {
      store.upsertSummary({
        ts, sessionId, project,
        completed: summaryText.slice(0, 900),
        files: delta.filesModified.join(', ').slice(0, 500),
      });
    }
  } else if (kind === 'enhanced-summary') {
    store.upsertSummary({ ...payload, ts, sessionId, project, enhanced: 1 });
    // rebuild-safety: guards live only in the state table, which a rebuild
    // wipes. Replaying this event restores a conservative guard so already-
    // enhanced sessions don't burn fresh enhancement calls. Live flow is
    // untouched: maybeEnhance wrote a valid guard just before the spawn.
    const guardKey = `enhanced:${sessionId}`;
    let guardValid = false;
    try {
      const g = JSON.parse(store.getState(guardKey));
      guardValid = typeof g.attempts === 'number' && typeof g.turnsAt === 'number';
    } catch { /* absent or legacy */ }
    if (!guardValid) {
      store.setState(guardKey, JSON.stringify({ attempts: 1, turnsAt: Number.MAX_SAFE_INTEGER, ts }));
    }
  } else if (kind === 'fact') {
    store.upsertFact({
      ts,
      scope: payload.scope === 'global' ? 'global' : 'project',
      project,
      text: payload.text,
      source: payload.source || 'manual',
    });
  } else if (kind === 'migrated-prompt') {
    store.insertPrompt({ ts, sessionId, project, text: payload.text, hash: payload.hash });
  } else if (kind === 'migrated-turn') {
    store.insertTurn({
      ts, sessionId, project,
      summary: payload.summary, toolsJson: payload.toolsJson,
      filesRead: payload.filesRead, filesModified: payload.filesModified,
      commands: payload.commands, errors: payload.errors, hash: payload.hash,
    });
  } else if (kind === 'migrated-summary') {
    store.upsertSummary({
      ts, sessionId, project,
      request: payload.request, completed: payload.completed,
      learned: payload.learned, nextSteps: payload.nextSteps, files: payload.files,
    });
  }
}

export async function runIndexerPass({ deadlineMs = 20_000 } = {}) {
  try {
    ensureDirs();
  } catch {
    return { skipped: 'data-dir-unavailable' };
  }
  const lock = acquireLock();
  if (!lock) return { skipped: 'locked' };
  const deadline = Date.now() + deadlineMs;
  let drained = 0;
  try {
    const store = openStore();
    let files = [];
    try { files = readdirSync(queueDir()).filter((f) => f.endsWith('.json')).sort(); } catch { files = []; }
    const touched = new Map(); // project -> cwd (for legacy names)
    const ended = new Set();
    let globalTouched = false; // a global fact must reach EVERY project's context
    for (const f of files) {
      if (Date.now() > deadline) break;
      if (!stillOwns(lock)) { store.close(); return { skipped: 'lock-taken-over' }; }
      const p = join(queueDir(), f);
      const ev = readJsonSafe(p);
      if (!ev) { try { unlinkSync(p); } catch { /* leave it */ } continue; }
      try {
        archiveAppend(ev); // archive-first: at-least-once, dedup via content_hash
        applyEvent(store, ev);
      } catch (err) {
        if (err instanceof StoreBusyError) break; // DB busy: stop, retry next pass
        // poison event: archived already, don't let it wedge the queue
      }
      try { unlinkSync(p); } catch { /* next pass re-runs it; dedup absorbs */ }
      drained++;
      if (ev.project) touched.set(normalizeSlug(ev.project).replace(/[^a-zA-Z0-9-]/g, '-'), ev.cwd || '');
      if (ev.kind === 'fact' && ev.payload?.scope === 'global') globalTouched = true;
      if (ev.kind === 'end') ended.add(ev.sessionId);
    }
    const cfg = loadConfig();
    const aliases = cfg.projectAliases || {};
    if (globalTouched) {
      // rebuild every existing context file (bounded; each is one cheap query)
      try {
        for (const f of readdirSync(contextDir()).filter((x) => x.endsWith('.md')).slice(0, 60)) {
          if (Date.now() > deadline) break;
          const p = f.slice(0, -3);
          if (!touched.has(p)) touched.set(p, '');
        }
      } catch { /* no context dir yet */ }
    }
    for (const [project, cwd] of touched) {
      try {
        const legacy = [...legacyProjectNames(cwd), ...(aliases[project] || [])];
        writeContextFile(project, buildContextMarkdown(store, project, legacy));
      } catch { /* context rebuild is best-effort */ }
    }
    for (const sessionId of ended) {
      if (!stillOwns(lock)) break;
      try { maybeEnhance(store, sessionId); } catch { /* enhancement is optional */ }
    }
    // idle sessions: long-running agent windows never fire SessionEnd, so
    // polish sessions that have gone quiet (config-gated; 0 disables).
    // Capped per pass: an upgrade/enable must trickle, never burst.
    try {
      const idleMin = cfg.enhanceIdleMinutes ?? 30;
      if (cfg.enhance && idleMin > 0) {
        let spawned = 0;
        for (const s of store.idleSessions(idleMin * 60_000)) {
          if (spawned >= IDLE_SPAWN_CAP || Date.now() > deadline || !stillOwns(lock)) break;
          if (ended.has(s.session_id)) continue;
          if (maybeEnhance(store, s.session_id)) spawned++;
        }
      }
    } catch { /* idle scan is best-effort */ }
    store.close();
  } finally {
    // never delete a lock another pass now owns
    if (stillOwns(lock)) rmSync(lock.dir, { recursive: true, force: true });
  }
  return { drained };
}
