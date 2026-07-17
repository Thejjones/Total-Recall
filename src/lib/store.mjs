// Storage ladder: better-sqlite3+FTS5 -> node:sqlite plain tables -> JSONL scan.
// openStore() never throws; the worst case is a read-only-ish JSONL engine.
// Queue files stay durable when a write fails, so losing a rung loses nothing.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbPath, archiveDir, ensureDirs } from './paths.mjs';

const require = createRequire(import.meta.url);

export class StoreBusyError extends Error {
  constructor(cause) {
    super('store busy');
    this.name = 'StoreBusyError';
    this.cause = cause;
  }
}

export function contentHash(...parts) {
  return createHash('sha1').update(parts.join('|')).digest('hex');
}

// Unicode-aware normalization: keep letters/digits of ANY script (Cyrillic and
// CJK facts must not collapse to identical near-empty strings — review C2).
function factNorm(text) {
  return String(text).toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
}

function factHash(scope, project, clean) {
  return contentHash('fact', scope, scope === 'global' ? '' : (project || ''), factNorm(clean));
}

// English function words carry no meaning for near-dup detection and are
// filtered out. Negation words (not/never/no) are deliberately NOT in this
// list — they must count as meaningful tokens so "never uses X" and "uses X"
// read as different facts. (Non-English facts simply skip this filter.)
const FACT_STOPWORDS = new Set([
  'the', 'for', 'and', 'with', 'from', 'via', 'are', 'was', 'has', 'had', 'can',
  'all', 'any', 'but', 'its', 'this', 'that', 'you', 'your', 'when', 'then',
  'than', 'into', 'onto', 'over', 'under', 'does', 'did', 'will', 'would',
  'should', 'could', 'been', 'being', 'only', 'also', 'just', 'very', 'each',
  'every', 'some', 'most', 'more', 'less', 'who', 'what', 'where', 'why', 'how',
]);

function factTokens(text) {
  return new Set(factNorm(text).split(' ').filter((t) => t.length > 2 && !FACT_STOPWORDS.has(t)));
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS prompts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT, session_id TEXT, project TEXT, text TEXT,
  content_hash TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS turns(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT, session_id TEXT, project TEXT, prompt_id INTEGER,
  summary TEXT, tools_json TEXT, files_read TEXT, files_modified TEXT,
  commands TEXT, errors TEXT,
  content_hash TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS summaries(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT, session_id TEXT UNIQUE, project TEXT,
  request TEXT, completed TEXT, learned TEXT, next_steps TEXT, files TEXT,
  enhanced INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS facts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT, scope TEXT DEFAULT 'project', project TEXT, text TEXT,
  source TEXT DEFAULT 'enhancer',
  last_confirmed TEXT, access_count INTEGER DEFAULT 0,
  content_hash TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS idx_prompts_project ON prompts(project, ts);
CREATE INDEX IF NOT EXISTS idx_turns_project ON turns(project, ts);
CREATE INDEX IF NOT EXISTS idx_summaries_project ON summaries(project, ts);
`;

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(kind, ref_id UNINDEXED, project, text);
`;

function isBusy(err) {
  const code = err && (err.code || err.errcode);
  return code === 'SQLITE_BUSY' || code === 5 || /database is locked|busy/i.test(String(err && err.message));
}

function tryBetterSqlite() {
  try {
    const Database = require('better-sqlite3');
    const db = new Database(dbPath());
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 2000');
    db.pragma('synchronous = NORMAL');
    db.exec(SCHEMA);
    db.exec(FTS_SCHEMA);
    return { flavor: 'better', db };
  } catch {
    return null;
  }
}

function tryNodeSqlite() {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath());
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 2000');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(SCHEMA);
    return { flavor: 'node', db };
  } catch {
    return null;
  }
}

// Both sqlite flavors expose prepare().run/get/all with compatible shapes.
function sqliteStore(engine, { flavor, db }) {
  const prep = (sql) => db.prepare(sql);
  const run = (sql, ...args) => {
    try {
      return prep(sql).run(...args);
    } catch (err) {
      if (isBusy(err)) throw new StoreBusyError(err);
      throw err;
    }
  };
  const all = (sql, ...args) => prep(sql).all(...args);
  const get = (sql, ...args) => prep(sql).get(...args);
  const hasFts = engine === 'fts5';

  const ftsInsert = (kind, refId, project, text) => {
    if (!hasFts || !text) return;
    run('INSERT INTO mem_fts(kind, ref_id, project, text) VALUES (?,?,?,?)', kind, String(refId), project, text);
  };

  return {
    engine,
    insertPrompt({ ts, sessionId, project, text, hash }) {
      hash = hash || contentHash('prompt', sessionId, ts, text);
      const res = run(
        'INSERT OR IGNORE INTO prompts(ts, session_id, project, text, content_hash) VALUES (?,?,?,?,?)',
        ts, sessionId, project, text, hash
      );
      if (res.changes > 0) ftsInsert('prompt', res.lastInsertRowid, project, text);
      return res.changes > 0;
    },
    insertTurn({ ts, sessionId, project, summary, toolsJson, filesRead, filesModified, commands, errors, hash }) {
      const h = hash || contentHash('turn', sessionId, ts, summary || '');
      const res = run(
        `INSERT OR IGNORE INTO turns(ts, session_id, project, summary, tools_json, files_read, files_modified, commands, errors, content_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        ts, sessionId, project, summary || '', toolsJson || '{}',
        filesRead || '', filesModified || '', commands || '', errors || '', h
      );
      if (res.changes > 0) {
        ftsInsert('turn', res.lastInsertRowid, project,
          [summary, filesRead, filesModified, commands, errors].filter(Boolean).join('\n'));
      }
      return res.changes > 0;
    },
    upsertSummary({ ts, sessionId, project, request, completed, learned, nextSteps, files, enhanced = 0 }) {
      run(
        `INSERT INTO summaries(ts, session_id, project, request, completed, learned, next_steps, files, enhanced)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET
           ts = excluded.ts,
           project = excluded.project,
           request = COALESCE(NULLIF(excluded.request, ''), summaries.request),
           completed = COALESCE(NULLIF(excluded.completed, ''), summaries.completed),
           learned = COALESCE(NULLIF(excluded.learned, ''), summaries.learned),
           next_steps = COALESCE(NULLIF(excluded.next_steps, ''), summaries.next_steps),
           files = COALESCE(NULLIF(excluded.files, ''), summaries.files),
           enhanced = MAX(excluded.enhanced, summaries.enhanced)
         WHERE excluded.enhanced >= summaries.enhanced`,
        ts, sessionId, project, request || '', completed || '', learned || '', nextSteps || '', files || '', enhanced
      );
      const row = get('SELECT id FROM summaries WHERE session_id = ?', sessionId);
      if (row) {
        if (hasFts) run('DELETE FROM mem_fts WHERE kind = ? AND ref_id = ?', 'summary', String(row.id));
        ftsInsert('summary', row.id, project,
          [request, completed, learned, nextSteps].filter(Boolean).join('\n'));
      }
    },
    search(query, { project, limit = 20 } = {}) {
      const q = String(query || '').trim();
      if (!q) return [];
      if (hasFts) {
        // OR semantics with BM25 rank: docs with more query terms float up,
        // but a partial match still returns results.
        const match = q.split(/\s+/).map((t) => '"' + t.replace(/"/g, '') + '"').join(' OR ');
        const rows = project
          ? all("SELECT kind, ref_id, project, snippet(mem_fts, 3, '[', ']', '...', 24) AS snip FROM mem_fts WHERE mem_fts MATCH ? AND project = ? ORDER BY rank LIMIT ?", match, project, limit)
          : all("SELECT kind, ref_id, project, snippet(mem_fts, 3, '[', ']', '...', 24) AS snip FROM mem_fts WHERE mem_fts MATCH ? ORDER BY rank LIMIT ?", match, limit);
        return rows.map((r) => hydrate(r.kind, r.ref_id, r.project, r.snip));
      }
      // plain rung: LIKE across tables, newest first
      const like = '%' + q.replace(/[%_]/g, ' ') + '%';
      const proj = project ? ' AND project = ?' : '';
      const args = project ? [like, project] : [like];
      const out = [];
      for (const [kind, sql] of [
        ['fact', `SELECT id, last_confirmed AS ts, project, text FROM facts WHERE (text LIKE ? OR text LIKE ? OR text LIKE ? OR text LIKE ?)${proj} ORDER BY last_confirmed DESC LIMIT ?`],
        ['summary', `SELECT id, ts, project, (request || ' ' || completed) AS text FROM summaries WHERE (request LIKE ? OR completed LIKE ? OR learned LIKE ? OR next_steps LIKE ?)${proj} ORDER BY ts DESC LIMIT ?`],
        ['turn', `SELECT id, ts, project, summary AS text FROM turns WHERE (summary LIKE ? OR files_modified LIKE ? OR commands LIKE ? OR errors LIKE ?)${proj} ORDER BY ts DESC LIMIT ?`],
        ['prompt', `SELECT id, ts, project, text FROM prompts WHERE (text LIKE ? OR text LIKE ? OR text LIKE ? OR text LIKE ?)${proj} ORDER BY ts DESC LIMIT ?`],
      ]) {
        const a = [like, like, like, like, ...(project ? [project] : []), limit];
        for (const r of all(sql, ...a)) {
          out.push({ kind, ts: r.ts, project: r.project, snippet: clip(r.text, 240) });
        }
      }
      return out.sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, limit);
    },
    getRecentForProject(project, { turns = 8, summaries = 3 } = {}, legacyProjects = []) {
      const projs = [project, ...legacyProjects];
      const ph = projs.map(() => '?').join(',');
      return {
        turns: all(`SELECT ts, session_id, summary, files_modified, errors FROM turns WHERE project IN (${ph}) ORDER BY ts DESC LIMIT ?`, ...projs, turns),
        summaries: all(`SELECT ts, session_id, request, completed, learned, next_steps, files, enhanced FROM summaries WHERE project IN (${ph}) ORDER BY ts DESC LIMIT ?`, ...projs, summaries),
      };
    },
    // Insert a durable fact, or refresh last_confirmed on a near-duplicate.
    // Near-dup = same normalized hash, OR near-containment of the smaller
    // fact's meaningful tokens in an existing same-scope fact (the mem0
    // lesson: junk accumulates unless the write path itself consolidates).
    // On a containment refresh the LONGER text survives — a terse restatement
    // must never destroy detail, and negation words are stopword-filtered out
    // of the token sets so contradictory facts coexist rather than merge.
    upsertFact({ ts, scope = 'project', project, text, source = 'enhancer' }) {
      const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
      if (clean.length < 8) return { stored: false, reason: 'too-short' };
      const hash = factHash(scope, project, clean);
      const existingByHash = get('SELECT id FROM facts WHERE content_hash = ?', hash);
      if (existingByHash) {
        run('UPDATE facts SET last_confirmed = ? WHERE id = ?', ts, existingByHash.id);
        return { stored: false, reason: 'refreshed', id: existingByHash.id };
      }
      const tokens = factTokens(clean);
      const candidates = scope === 'global'
        ? all("SELECT id, text FROM facts WHERE scope = 'global' ORDER BY ts DESC LIMIT 200")
        : all("SELECT id, text FROM facts WHERE scope = 'project' AND project = ? ORDER BY ts DESC LIMIT 200", project);
      for (const c of candidates) {
        const ct = factTokens(c.text);
        if (!ct.size || !tokens.size) continue;
        let shared = 0;
        for (const t of tokens) if (ct.has(t)) shared++;
        const containment = shared / Math.min(tokens.size, ct.size);
        if (containment >= 0.8 && shared >= 3) {
          const keep = String(c.text).length >= clean.length ? String(c.text) : clean;
          const newHash = factHash(scope, project, keep);
          try {
            run('UPDATE facts SET last_confirmed = ?, text = ?, content_hash = ? WHERE id = ?', ts, keep, newHash, c.id);
          } catch (err) {
            if (err instanceof StoreBusyError) throw err;
            // UNIQUE collision on the recomputed hash: another row already says
            // this — just confirm the existing candidate row.
            run('UPDATE facts SET last_confirmed = ? WHERE id = ?', ts, c.id);
          }
          if (hasFts) {
            run('DELETE FROM mem_fts WHERE kind = ? AND ref_id = ?', 'fact', String(c.id));
            ftsInsert('fact', c.id, scope === 'global' ? '(global)' : project, keep);
          }
          return { stored: false, reason: 'refreshed', id: c.id };
        }
      }
      const res = run(
        'INSERT INTO facts(ts, scope, project, text, source, last_confirmed, content_hash) VALUES (?,?,?,?,?,?,?)',
        ts, scope, scope === 'global' ? '' : (project || ''), clean, source, ts, hash
      );
      ftsInsert('fact', res.lastInsertRowid, scope === 'global' ? '(global)' : project, clean);
      return { stored: true, id: res.lastInsertRowid };
    },
    getFacts({ project, staleDays = 90, projectLimit = 10, globalLimit = 5 } = {}) {
      const cutoff = new Date(Date.now() - staleDays * 86_400_000).toISOString();
      return {
        project: project
          ? all("SELECT id, text, last_confirmed, source FROM facts WHERE scope = 'project' AND project = ? AND last_confirmed >= ? ORDER BY last_confirmed DESC LIMIT ?", project, cutoff, projectLimit)
          : [],
        global: all("SELECT id, text, last_confirmed, source FROM facts WHERE scope = 'global' AND last_confirmed >= ? ORDER BY last_confirmed DESC LIMIT ?", cutoff, globalLimit),
      };
    },
    getState(key) {
      const row = get('SELECT value FROM state WHERE key = ?', key);
      return row ? row.value : null;
    },
    allState() {
      try { return all('SELECT key, value FROM state'); } catch { return []; }
    },
    hasFtsTable() {
      // works on every rung — reads sqlite_master, never the virtual table
      try { return Boolean(get("SELECT name FROM sqlite_master WHERE name = 'mem_fts'")); } catch { return false; }
    },
    setState(key, value) {
      run('INSERT INTO state(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
    },
    counts() {
      return {
        prompts: get('SELECT COUNT(*) c FROM prompts').c,
        turns: get('SELECT COUNT(*) c FROM turns').c,
        summaries: get('SELECT COUNT(*) c FROM summaries').c,
        facts: get('SELECT COUNT(*) c FROM facts').c,
      };
    },
    begin() { try { db.exec('BEGIN'); } catch { /* nested/busy: proceed unbatched */ } },
    commit() { try { db.exec('COMMIT'); } catch { /* nothing open */ } },
    distinctProjects() {
      try {
        return all(`SELECT DISTINCT project FROM (
          SELECT project FROM prompts UNION SELECT project FROM turns UNION SELECT project FROM summaries
        )`).map((r) => r.project);
      } catch { return []; }
    },
    renameProject(oldP, newP) {
      run('UPDATE prompts SET project = ? WHERE project = ?', newP, oldP);
      run('UPDATE turns SET project = ? WHERE project = ?', newP, oldP);
      run('UPDATE summaries SET project = ? WHERE project = ?', newP, oldP);
      run('UPDATE facts SET project = ? WHERE project = ?', newP, oldP);
      if (hasFts) run('UPDATE mem_fts SET project = ? WHERE project = ?', newP, oldP);
      run("UPDATE state SET value = ? WHERE value = ? AND key LIKE 'project:%'", newP, oldP);
      // fact hashes embed the project slug — recompute under the merged slug,
      // deleting rows whose recomputed hash collides (same fact from both
      // pre-merge keys; the newest-confirmed copy survives)
      for (const f of all("SELECT id, text, last_confirmed FROM facts WHERE scope = 'project' AND project = ? ORDER BY last_confirmed DESC", newP)) {
        const h = factHash('project', newP, String(f.text));
        try {
          run('UPDATE facts SET content_hash = ? WHERE id = ?', h, f.id);
        } catch (err) {
          if (err instanceof StoreBusyError) throw err;
          run('DELETE FROM facts WHERE id = ?', f.id); // older duplicate
          if (hasFts) run('DELETE FROM mem_fts WHERE kind = ? AND ref_id = ?', 'fact', String(f.id));
        }
      }
    },
    // --- viewer queries (read-only, best-effort) ---
    projectsOverview(limit = 100) {
      try {
        const rows = all(`
          SELECT t.project,
                 COUNT(*) AS turns,
                 (SELECT COUNT(*) FROM summaries s WHERE s.project = t.project) AS summaries,
                 MAX(t.ts) AS last_ts
          FROM turns t GROUP BY t.project ORDER BY last_ts DESC LIMIT ?`, limit);
        return rows;
      } catch { return []; }
    },
    dailyActivity(days = 14) {
      try {
        const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
        return all(`
          SELECT substr(ts, 1, 10) AS day, COUNT(*) AS c
          FROM turns WHERE ts >= ? GROUP BY day ORDER BY day`, since);
      } catch { return []; }
    },
    recentFeed(limit = 120) {
      try {
        return all(`
          SELECT kind, ts, project, session_id, text, extra FROM (
            SELECT 'turn' AS kind, ts, project, session_id, summary AS text, files_modified AS extra FROM turns
            UNION ALL
            SELECT 'summary' AS kind, ts, project, session_id,
                   COALESCE(NULLIF(completed, ''), request) AS text, next_steps AS extra FROM summaries
            UNION ALL
            SELECT 'prompt' AS kind, ts, project, session_id, text, '' AS extra FROM prompts
          ) ORDER BY ts DESC LIMIT ?`, limit);
      } catch { return []; }
    },
    turnCount(sessionId) {
      try { return get('SELECT COUNT(*) c FROM turns WHERE session_id = ?', sessionId).c; } catch { return 0; }
    },
    // sessions with no new turns for idleMs but activity within lookbackMs —
    // candidates for idle enhancement. ISO strings compare lexicographically.
    idleSessions(idleMs, lookbackMs = 7 * 86_400_000, minTurns = 2) {
      try {
        const cutoff = new Date(Date.now() - idleMs).toISOString();
        const lookback = new Date(Date.now() - lookbackMs).toISOString();
        // 'cm-' sessions are migrated claude-mem history — they already carry
        // summaries and must never burn enhancement calls
        return all(`
          SELECT session_id, project, COUNT(*) AS turns, MAX(ts) AS last
          FROM turns WHERE ts >= ? AND session_id NOT LIKE 'cm-%'
          GROUP BY session_id
          HAVING MAX(ts) < ? AND COUNT(*) >= ?`, lookback, cutoff, minTurns);
      } catch { return []; }
    },
    turnsForSession(sessionId, limit = 20) {
      try {
        return all(`SELECT ts, session_id, project, summary, files_modified, errors
          FROM turns WHERE session_id = ? ORDER BY ts DESC LIMIT ?`, sessionId, limit).reverse();
      } catch { return []; }
    },
    lastCaptureTs() {
      try {
        const r = get(`SELECT MAX(ts) AS m FROM (
          SELECT MAX(ts) AS ts FROM turns
          UNION ALL SELECT MAX(ts) FROM prompts
          UNION ALL SELECT MAX(ts) FROM summaries)`);
        return r ? r.m : null;
      } catch { return null; }
    },
    close() {
      try { db.close(); } catch { /* already closed */ }
    },
  };

  function hydrate(kind, refId, project, snip) {
    try {
      const sql = kind === 'prompt' ? 'SELECT ts FROM prompts WHERE id = ?'
        : kind === 'turn' ? 'SELECT ts FROM turns WHERE id = ?'
          : kind === 'fact' ? 'SELECT last_confirmed AS ts FROM facts WHERE id = ?'
            : 'SELECT ts FROM summaries WHERE id = ?';
      const row = get(sql, Number(refId));
      return { kind, ts: row ? row.ts : '', project, snippet: clip(snip, 240) };
    } catch {
      return { kind, ts: '', project, snippet: clip(snip, 240) };
    }
  }
}

function clip(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Last-resort engine: archives are the data. Inserts succeed as no-ops
// (the indexer has already archived the event); search scans newest files.
function jsonlStore() {
  return {
    engine: 'jsonl',
    insertPrompt() { return true; },
    insertTurn() { return true; },
    upsertSummary() {},
    search(query, { project, limit = 20 } = {}) {
      const q = String(query || '').toLowerCase();
      if (!q) return [];
      const out = [];
      try {
        const files = readdirSync(archiveDir()).filter((f) => f.endsWith('.jsonl')).sort().reverse().slice(0, 2);
        for (const f of files) {
          const lines = readFileSync(join(archiveDir(), f), 'utf8').split('\n');
          for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
            const line = lines[i];
            if (!line || !line.toLowerCase().includes(q)) continue;
            try {
              const ev = JSON.parse(line);
              if (project && ev.project !== project) continue;
              out.push({ kind: ev.kind || 'event', ts: ev.ts || '', project: ev.project || '', snippet: clip(line, 240) });
            } catch { /* skip corrupt line */ }
          }
        }
      } catch { /* no archives yet */ }
      return out;
    },
    getRecentForProject() { return { turns: [], summaries: [] }; },
    getState() { return null; },
    setState() {},
    allState() { return []; },
    hasFtsTable() { return false; },
    counts() { return { prompts: 0, turns: 0, summaries: 0, facts: 0 }; },
    upsertFact() { return { stored: false, reason: 'no-engine' }; },
    getFacts() { return { project: [], global: [] }; },
    begin() {},
    commit() {},
    distinctProjects() { return []; },
    renameProject() {},
    projectsOverview() { return []; },
    dailyActivity() { return []; },
    recentFeed() { return []; },
    turnCount() { return 0; },
    idleSessions() { return []; },
    turnsForSession() { return []; },
    lastCaptureTs() { return null; },
    close() {},
  };
}

export function openStore() {
  try {
    ensureDirs();
  } catch {
    return jsonlStore();
  }
  const force = process.env.RECALL_FORCE_ENGINE;
  try {
    if (!force || force === 'fts5') {
      const h = tryBetterSqlite();
      if (h) return sqliteStore('fts5', h);
      if (force === 'fts5') return jsonlStore();
    }
    if (!force || force === 'plain') {
      const h = tryNodeSqlite();
      if (h) return sqliteStore('plain', h);
      if (force === 'plain') return jsonlStore();
    }
  } catch { /* fall through to jsonl */ }
  return jsonlStore();
}
