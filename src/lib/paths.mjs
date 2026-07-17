// Path + filesystem primitives for Recall. Pure stdlib; every caller treats
// failures here as "memory paused", never as a session error.
import { homedir } from 'node:os';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function dataDir() {
  return process.env.RECALL_DATA_DIR || join(homedir(), '.recall');
}

export function queueDir() { return join(dataDir(), 'queue'); }
export function archiveDir() { return join(dataDir(), 'archive'); }
export function contextDir() { return join(dataDir(), 'context'); }
export function locksDir() { return join(dataDir(), 'locks'); }
export function backupsDir() { return join(dataDir(), 'backups'); }
export function dbPath() { return join(dataDir(), 'recall.db'); }
export function configPath() { return join(dataDir(), 'config.json'); }

// Same convention Claude Code uses for ~/.claude/projects folder names:
// every character outside [a-zA-Z0-9-] becomes '-'.
// 'f:\Projects\DVS\Claude-Mem Alternative' -> 'f--Projects-DVS-Claude-Mem-Alternative'
// Windows drive letters are case-insensitive but sessions report F:\ or f:\
// depending on how they were launched (VS Code vs terminal) — normalize the
// drive letter to lowercase so one folder is always one project key.
export function projectSlug(cwd) {
  const s = String(cwd || 'unknown').replace(/^([A-Za-z]):/, (m, d) => d.toLowerCase() + ':');
  return s.replace(/[^a-zA-Z0-9-]/g, '-');
}

// The same normalization for values that are ALREADY slugs (e.g. rows written
// before drive-letter normalization existed): 'F--x' -> 'f--x'.
export function normalizeSlug(slug) {
  return String(slug || '').replace(/^([A-Za-z])--/, (m, d) => d.toLowerCase() + '--');
}

export function ensureDirs() {
  for (const d of [dataDir(), queueDir(), archiveDir(), contextDir(), locksDir(), backupsDir()]) {
    mkdirSync(d, { recursive: true });
  }
}

// One file per event: concurrent sessions never write to the same file, so
// there is no append-interleaving risk on Windows.
export function writeQueueEvent(obj) {
  mkdirSync(queueDir(), { recursive: true });
  const name = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
  const p = join(queueDir(), name);
  writeFileSync(p, JSON.stringify(obj));
  return p;
}

export function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function loadConfig() {
  return readJsonSafe(configPath()) || {};
}
