// Optional LLM polish of session summaries. Strictly an enhancement layer:
// config-gated, bounded attempts per session, runs as a detached child with a
// hard self-kill deadline. If it never runs, the deterministic summary stands.
//
// Trigger paths (both inside the indexer's single-writer lock):
//   - SessionEnd events
//   - idle sessions (no new turns for enhanceIdleMinutes, config-gated)
// Re-enhancement: allowed only when the session has captured NEW turns since
// the last attempt, capped at MAX_ATTEMPTS total, so long-running agent
// sessions get refreshed summaries without ever spinning.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { loadConfig } from './paths.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_ATTEMPTS = 3;

function readGuard(store, key) {
  const raw = store.getState(key);
  if (!raw) return { attempts: 0, turnsAt: -1 };
  try {
    const g = JSON.parse(raw);
    if (typeof g.attempts === 'number' && typeof g.turnsAt === 'number') return g;
  } catch { /* legacy plain-timestamp value from v0.1 */ }
  // legacy mark = "enhanced once, never re-enhance" (no turn count recorded)
  return { attempts: 1, turnsAt: Number.MAX_SAFE_INTEGER };
}

export function maybeEnhance(store, sessionId) {
  if (!sessionId) return false;
  const cfg = loadConfig();
  if (!cfg.enhance) return false; // absent config or false => disabled
  // ALWAYS the all-time count: guard.turnsAt semantics require one metric.
  // (idleSessions' windowed count is for eligibility only — passing it here
  // caused both spurious and missed re-enhancements; review 2026-07-15.)
  const turns = store.turnCount(sessionId);
  if (turns < 1) return false;
  const key = `enhanced:${sessionId}`;
  const guard = readGuard(store, key);
  if (guard.attempts >= MAX_ATTEMPTS) return false;
  if (guard.attempts > 0 && turns <= guard.turnsAt) return false; // nothing new to say
  store.setState(key, JSON.stringify({
    attempts: guard.attempts + 1,
    turnsAt: turns,
    ts: new Date().toISOString(),
  }));
  const child = spawn(process.execPath, [join(HERE, 'enhance-child.mjs'), String(sessionId)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  return true;
}
