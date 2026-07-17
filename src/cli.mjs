#!/usr/bin/env node
// Recall CLI. On-demand only — nothing here runs unless a human or the model
// invokes it. Subcommands: search | status | context | doctor | rebuild |
// migrate | install | uninstall | index
import {
  readFileSync, writeFileSync, readdirSync, existsSync, rmSync, mkdirSync,
  appendFileSync, statSync, copyFileSync, renameSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  dataDir, queueDir, archiveDir, contextDir, dbPath, configPath,
  projectSlug, ensureDirs, readJsonSafe, loadConfig,
} from './lib/paths.mjs';
import { openStore, contentHash } from './lib/store.mjs';
import { runIndexerPass, applyEvent, writeContextFile } from './lib/indexer.mjs';
import { buildContextMarkdown, legacyProjectNames } from './lib/context.mjs';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const [, , cmd, ...rest] = process.argv;
const flags = {};
const positional = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) {
    const key = rest[i].slice(2);
    if (i + 1 < rest.length && !rest[i + 1].startsWith('--')) { flags[key] = rest[++i]; } else { flags[key] = true; }
  } else {
    positional.push(rest[i]);
  }
}

const commands = {
  search, status, context, doctor, rebuild, migrate, install, uninstall, index, viewer, normalize, remember,
};

if (!commands[cmd]) {
  console.log('Usage: node src/cli.mjs <search|status|context|doctor|rebuild|migrate|install|uninstall|index> [args]');
  console.log('  search "query" [--project <slug>] [--limit N]');
  console.log('  context [--project <slug>]     print what SessionStart would inject');
  console.log('  status | doctor                health and stats');
  console.log('  index                          run one indexer pass now');
  console.log('  rebuild                        rebuild the DB from archive JSONL');
  console.log('  migrate                        import ~/.claude-mem/claude-mem.db');
  console.log('  install | uninstall            add/remove hooks in ~/.claude/settings.json');
  console.log('  viewer [--watch] [--no-open]   generate + open the HTML dashboard');
  console.log('  normalize                      merge project rows split by drive-letter case');
  console.log('  remember "fact" [--global]     store a durable fact (project-scoped by default)');
  process.exit(cmd ? 1 : 0);
}

await commands[cmd]();
process.exit(0);

// ---------------------------------------------------------------------------

async function search() {
  const q = positional.join(' ');
  if (!q) { console.log('usage: search "query" [--project <slug>] [--limit N]'); return; }
  const store = openStore();
  const results = store.search(q, { project: flags.project, limit: Number(flags.limit || 20) });
  store.close();
  if (!results.length) { console.log(`No matches for "${q}" (engine: ${store.engine})`); return; }
  for (const r of results) {
    console.log(`[${String(r.ts).slice(0, 16)}] (${r.kind}) ${r.project}\n  ${r.snippet}`);
  }
}

async function context() {
  const store = openStore();
  const cwd = process.cwd();
  const project = flags.project || projectSlug(cwd);
  const aliases = loadConfig().projectAliases || {};
  const legacy = [...(flags.project ? [] : legacyProjectNames(cwd)), ...(aliases[project] || [])];
  const text = buildContextMarkdown(store, project, legacy);
  store.close();
  console.log(text || `(no memory yet for project ${project})`);
}

async function status() {
  const store = openStore();
  const counts = store.counts();
  const q = queueStats();
  const queueDepth = q.depth;
  let contexts = [];
  try { contexts = readdirSync(contextDir()).filter((f) => f.endsWith('.md')); } catch { /* none */ }
  console.log(`Total Recall status`);
  console.log(`  data dir     : ${dataDir()}`);
  console.log(`  engine       : ${store.engine}`);
  console.log(`  prompts      : ${counts.prompts}`);
  console.log(`  turns        : ${counts.turns}`);
  console.log(`  summaries    : ${counts.summaries}`);
  console.log(`  facts        : ${counts.facts}`);
  console.log(`  queue depth  : ${queueDepth}${queueDepth ? ` (oldest ${Math.round(q.oldestMs / 60_000)}m)` : ''}`);
  console.log(`  context files: ${contexts.length}`);
  console.log(`  enhance      : ${loadConfig().enhance ? 'on' : 'off'}`);
  const inj = lastInjection();
  console.log(`  last inject  : ${inj ? `${inj.ts} → ${inj.slug} (${inj.bytes})` : 'none logged yet'}`);
  store.close();
}

function queueStats() {
  try {
    const files = readdirSync(queueDir()).filter((f) => f.endsWith('.json'));
    let oldestMs = 0;
    for (const f of files) {
      const born = parseInt(f, 10); // filenames are `${Date.now()}-${pid}-${rand}.json`
      if (Number.isFinite(born)) oldestMs = Math.max(oldestMs, Date.now() - born);
    }
    return { depth: files.length, oldestMs };
  } catch {
    return { depth: 0, oldestMs: 0 };
  }
}

function lastInjection() {
  try {
    const lines = readFileSync(join(dataDir(), 'logs', 'inject.log'), 'utf8').trim().split('\n');
    const [ts, slug, bytes] = lines[lines.length - 1].split(' ');
    return { ts, slug, bytes };
  } catch {
    return null;
  }
}

async function doctor() {
  const checks = [];
  const ok = (name, pass, note = '') => checks.push({ name, pass, note });

  try { ensureDirs(); ok('data dir writable', true, dataDir()); } catch (e) { ok('data dir writable', false, String(e.message)); }

  let engine = 'jsonl';
  let ftsStale = false;
  try {
    const s = openStore();
    engine = s.engine;
    ftsStale = s.getState('fts:stale') === '1';
    s.close();
  } catch { /* openStore never throws */ }
  ok('storage engine', engine !== 'jsonl', engine + (engine === 'fts5' ? ' (full-text search)' : engine === 'plain' ? ' (LIKE search; npm install better-sqlite3 for FTS5)' : ' (archive scan only)'));
  if (ftsStale) ok('full-text index fresh', false, 'stale after normalize on a non-FTS engine — run: node src/cli.mjs rebuild');

  try {
    const p = join(queueDir(), `doctor-${Date.now()}.json`);
    writeFileSync(p, '{}'); rmSync(p);
    ok('queue writable', true);
  } catch (e) { ok('queue writable', false, String(e.message)); }

  const q = queueStats();
  const oldestMin = Math.round(q.oldestMs / 60_000);
  ok('queue drained', q.depth < 50 && q.oldestMs < 3_600_000,
    `${q.depth} pending${q.depth ? `, oldest ${oldestMin}m` : ''}${q.depth >= 50 || q.oldestMs >= 3_600_000 ? ' — ingestion may be wedged; run: node src/cli.mjs index' : ''}`);

  const settings = readJsonSafe(settingsPath());
  const hookCount = countRecallHooks(settings);
  ok('hooks installed', hookCount === 4, `${hookCount}/4 in ${settingsPath()}`);

  const lock = join(dataDir(), 'locks', 'indexer.lock');
  let lockNote = 'no lock held';
  let lockOk = true;
  try {
    const age = Date.now() - statSync(lock).mtimeMs;
    lockOk = age < 60_000;
    lockNote = `lock age ${Math.round(age / 1000)}s${lockOk ? ' (active pass)' : ' (STALE — will be taken over on next pass)'}`;
  } catch { /* no lock */ }
  ok('indexer lock', lockOk, lockNote);

  for (const c of checks) console.log(`${c.pass ? 'PASS' : 'WARN'}  ${c.name}${c.note ? ` — ${c.note}` : ''}`);
  console.log('\nNothing Total Recall does can block a session: capture hooks are async,');
  console.log('injection reads one local file with a 1.5s watchdog, and there is no daemon.');
}

async function index() {
  const res = await runIndexerPass({ deadlineMs: Number(flags.deadline || 30_000) });
  console.log(JSON.stringify(res));
}

async function rebuild() {
  ensureDirs();
  // preserve state (enhancement guards, transcript offsets) across the wipe —
  // guards especially: losing them re-enhances a week of sessions (paid calls)
  let savedState = [];
  try {
    const pre = openStore();
    savedState = pre.allState();
    pre.close();
  } catch { /* no previous DB */ }
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath() + suffix, { force: true });
  const store = openStore();
  if (store.engine === 'jsonl') { console.log('No SQLite engine available; archives remain the store.'); return; }
  for (const { key, value } of savedState) {
    try { store.setState(key, value); } catch { /* replay will restore most */ }
  }
  store.setState('fts:stale', ''); // fresh DB, index rebuilt below
  let files = [];
  try { files = readdirSync(archiveDir()).filter((f) => f.endsWith('.jsonl')).sort(); } catch { /* none */ }
  let applied = 0;
  store.begin();
  for (const f of files) {
    for (const line of readFileSync(join(archiveDir(), f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { applyEvent(store, JSON.parse(line)); applied++; } catch { /* skip poison line */ }
      if (applied % 2000 === 0) { store.commit(); store.begin(); }
    }
  }
  store.commit();
  const counts = store.counts();
  store.close();
  console.log(`Rebuilt from ${files.length} archive file(s): ${applied} events -> ${JSON.stringify(counts)}`);
}

async function migrate() {
  ensureDirs();
  const src = flags.from || join(homedir(), '.claude-mem', 'claude-mem.db');
  if (!existsSync(src)) { console.log(`No claude-mem DB at ${src}`); return; }
  const { DatabaseSync } = require('node:sqlite');
  const cm = new DatabaseSync(src, { readOnly: true });
  const store = openStore();
  if (store.engine === 'jsonl') { console.log('No SQLite engine available; cannot migrate.'); cm.close(); return; }

  const archiveFile = join(archiveDir(), 'migrated-claude-mem.jsonl');
  const archLines = [];
  const record = (ev) => { archLines.push(JSON.stringify(ev)); };
  const stats = { prompts: 0, turns: 0, summaries: 0 };

  // sdk_sessions provides project lookup for user_prompts
  const projectBySession = new Map();
  try {
    for (const r of cm.prepare('SELECT id, memory_session_id, project FROM sdk_sessions').all()) {
      projectBySession.set(r.id, r.project);
      projectBySession.set(r.memory_session_id, r.project);
    }
  } catch { /* table shape changed; fall back below */ }

  store.begin();

  for (const r of cm.prepare('SELECT * FROM user_prompts').all()) {
    const ev = {
      kind: 'migrated-prompt',
      ts: r.created_at || new Date(r.created_at_epoch || 0).toISOString(),
      sessionId: `cm-${r.content_session_id}`,
      project: projectBySession.get(r.session_db_id) || 'claude-mem-import',
      payload: { text: String(r.prompt_text || '').slice(0, 10_000), hash: contentHash('claude-mem', 'user_prompts', r.id) },
    };
    record(ev);
    if (store.insertPrompt({ ts: ev.ts, sessionId: ev.sessionId, project: ev.project, text: ev.payload.text, hash: ev.payload.hash })) stats.prompts++;
  }

  for (const r of cm.prepare('SELECT * FROM observations').all()) {
    const summary = [r.title, r.subtitle, r.narrative || r.text].filter(Boolean).join(' — ').slice(0, 4000);
    const ev = {
      kind: 'migrated-turn',
      ts: r.created_at || new Date(r.created_at_epoch || 0).toISOString(),
      sessionId: `cm-${r.memory_session_id}`,
      project: r.project || 'claude-mem-import',
      payload: {
        summary,
        toolsJson: '{}',
        filesRead: String(r.files_read || '').slice(0, 2000),
        filesModified: String(r.files_modified || '').slice(0, 2000),
        commands: '',
        errors: '',
        hash: contentHash('claude-mem', 'observations', r.id),
      },
    };
    record(ev);
    if (store.insertTurn({ ts: ev.ts, sessionId: ev.sessionId, project: ev.project, ...ev.payload, hash: ev.payload.hash })) stats.turns++;
    if (stats.turns % 2000 === 0) { store.commit(); store.begin(); }
  }

  for (const r of cm.prepare('SELECT * FROM session_summaries').all()) {
    const ev = {
      kind: 'migrated-summary',
      ts: r.created_at || new Date(r.created_at_epoch || 0).toISOString(),
      sessionId: `cm-${r.memory_session_id}-${r.id}`, // unique per row: claude-mem allows several per session
      project: r.project || 'claude-mem-import',
      payload: {
        request: String(r.request || '').slice(0, 1500),
        completed: String(r.completed || '').slice(0, 1500),
        learned: String(r.learned || '').slice(0, 1500),
        nextSteps: String(r.next_steps || '').slice(0, 1500),
        files: String(r.files_edited || r.files_read || '').slice(0, 1000),
      },
    };
    record(ev);
    store.upsertSummary({ ts: ev.ts, sessionId: ev.sessionId, project: ev.project, ...ev.payload });
    stats.summaries++;
  }

  store.commit();
  cm.close();

  // archive once, idempotently: rewrite the migration archive wholesale
  writeFileSync(archiveFile, archLines.join('\n') + '\n');

  // build context files for every migrated project so injection works immediately
  const projects = new Set([...projectBySession.values()].filter(Boolean));
  for (const p of projects) {
    try { writeContextFile(p, buildContextMarkdown(store, p)); } catch { /* best effort */ }
  }

  const counts = store.counts();
  store.close();
  console.log(`Migrated (new rows) — prompts: ${stats.prompts}, turns: ${stats.turns}, summaries: ${stats.summaries}`);
  console.log(`Store totals now: ${JSON.stringify(counts)}`);
  console.log(`Archive written: ${archiveFile}`);
}

async function normalize() {
  const { normalizeSlug } = await import('./lib/paths.mjs');
  ensureDirs();
  const store = openStore();
  if (store.engine === 'jsonl') { console.log('No SQLite engine available; nothing to normalize.'); store.close(); return; }
  const mapping = new Map();
  for (const p of store.distinctProjects()) {
    const n = normalizeSlug(p);
    if (n !== p) mapping.set(p, n);
  }
  if (!mapping.size) { console.log('No case-split projects found — already normalized.'); store.close(); return; }
  try {
    store.begin();
    for (const [oldP, newP] of mapping) store.renameProject(oldP, newP);
    store.commit();
  } catch (err) {
    console.error(`normalize failed (database busy or locked?) — no changes reported as done: ${err.message}`);
    store.close();
    process.exit(1);
  }
  for (const [oldP, newP] of mapping) console.log(`merged: ${oldP} -> ${newP}`);
  // carry the pre-built context over so the next injection keeps its legacy
  // content; the next capture pass rebuilds it with full legacy/alias scope
  for (const [oldP, newP] of mapping) {
    const oldF = join(contextDir(), `${oldP}.md`);
    const newF = join(contextDir(), `${newP}.md`);
    try {
      if (existsSync(oldF)) {
        if (!existsSync(newF) || statSync(oldF).mtimeMs > statSync(newF).mtimeMs) renameSync(oldF, newF);
        else rmSync(oldF, { force: true });
      }
    } catch { /* best effort */ }
  }
  if (store.engine === 'plain' && store.hasFtsTable()) {
    store.setState('fts:stale', '1');
    console.log('WARNING: the full-text index could not be updated on this engine (better-sqlite3 unavailable).');
    console.log('Search may show stale project keys until you run: node src/cli.mjs rebuild');
  }
  console.log(`Normalized ${mapping.size} project key(s). Counts now consolidated.`);
  store.close();
}

async function remember() {
  const text = positional.join(' ').trim();
  if (!text) { console.log('usage: remember "durable fact" [--global] [--project <slug>]'); return; }
  if (text.length < 8) { console.error('Fact too short — give one complete sentence.'); process.exit(1); }
  ensureDirs();
  const { writeQueueEvent } = await import('./lib/paths.mjs');
  // --project is untrusted input that becomes a filename — same strip as ingest
  const project = flags.global ? '' : String(flags.project || projectSlug(process.cwd())).replace(/[^a-zA-Z0-9-]/g, '-');
  writeQueueEvent({
    kind: 'fact',
    ts: new Date().toISOString(),
    sessionId: 'manual',
    project,
    payload: { text, scope: flags.global ? 'global' : 'project', source: 'manual' },
  });
  const res = await runIndexerPass({ deadlineMs: 10_000 });
  const scope = flags.global ? 'global' : `project ${project}`;
  if (res.skipped) console.log(`Queued (${scope}): ${text} — an active indexer pass will land it momentarily.`);
  else console.log(`Remembered (${scope}): ${text}`);
}

async function viewer() {
  const { buildViewerHtml } = await import('./lib/viewer.mjs');
  const { spawn } = await import('node:child_process');
  ensureDirs();
  const out = join(dataDir(), 'viewer.html');
  const generate = () => {
    const store = openStore();
    const q = queueStats();
    const queueDepth = q.depth;
    const settings = readJsonSafe(settingsPath());
    const html = buildViewerHtml({
      generatedAt: new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC',
      counts: store.counts(),
      engine: store.engine,
      queueDepth,
      lastTs: store.lastCaptureTs(),
      lastInjectTs: lastInjection()?.ts || null,
      checks: [
        { name: 'hooks installed (4/4)', pass: countRecallHooks(settings) === 4 },
        { name: `search engine: ${store.engine}`, pass: store.engine !== 'jsonl' },
        { name: queueDepth ? `queue draining (${queueDepth} pending, oldest ${Math.round(q.oldestMs / 60_000)}m)` : 'queue draining', pass: queueDepth < 50 && q.oldestMs < 3_600_000 },
        { name: 'enhancer ' + (loadConfig().enhance ? 'on' : 'off'), pass: true },
      ],
      daily: store.dailyActivity(14),
      projects: store.projectsOverview(40),
      feed: store.recentFeed(120),
      dataDir: dataDir(),
      watch: Boolean(flags.watch),
    });
    store.close();
    writeFileSync(out, html);
  };

  generate();
  console.log(`Dashboard written: ${out}`);
  if (!flags['no-open']) {
    // open via the OS default browser; detached so the CLI can exit (or keep watching)
    const opener = process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '', out], { detached: true, stdio: 'ignore', windowsHide: true })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [out], { detached: true, stdio: 'ignore' });
    opener.unref();
  }
  if (flags.watch) {
    console.log('Watching — regenerating every 5s, page auto-refreshes. Ctrl+C to stop.');
    // a foreground loop the user runs on purpose; NOT a daemon (never in the hook path)
    // eslint-disable-next-line no-constant-condition
    while (true) {
      await new Promise((r) => setTimeout(r, 5000));
      try { generate(); } catch { /* transient (DB busy) — next tick */ }
    }
  }
}

// ---------------------------------------------------------------------------

function settingsPath() {
  if (process.env.RECALL_SETTINGS_PATH) return process.env.RECALL_SETTINGS_PATH;
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(configDir, 'settings.json');
}

function isRecallHook(h) {
  return typeof h.command === 'string' && /[/\\]src[/\\]hooks[/\\](capture|inject)\.mjs/.test(h.command);
}

function countRecallHooks(settings) {
  let n = 0;
  for (const entries of Object.values(settings?.hooks || {})) {
    for (const entry of entries || []) {
      for (const h of entry.hooks || []) if (isRecallHook(h)) n++;
    }
  }
  return n;
}

function stripRecallHooks(settings) {
  if (!settings.hooks) return settings;
  for (const [event, entries] of Object.entries(settings.hooks)) {
    const kept = (entries || [])
      .map((entry) => ({ ...entry, hooks: (entry.hooks || []).filter((h) => !isRecallHook(h)) }))
      .filter((entry) => (entry.hooks || []).length > 0);
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return settings;
}

async function install() {
  ensureDirs();
  const spath = settingsPath();
  const settings = readJsonSafe(spath) || {};
  // backup before touching anything
  const backups = join(dataDir(), 'backups');
  mkdirSync(backups, { recursive: true });
  if (existsSync(spath)) copyFileSync(spath, join(backups, `settings-${Date.now()}.json`));

  stripRecallHooks(settings); // idempotent reinstall
  settings.hooks = settings.hooks || {};

  const root = ROOT.replace(/\\/g, '/');
  const nodeCmd = (script, arg) => `node "${root}/src/hooks/${script}"${arg ? ' ' + arg : ''}`;
  const add = (event, matcher, hook) => {
    settings.hooks[event] = settings.hooks[event] || [];
    settings.hooks[event].push(matcher ? { matcher, hooks: [hook] } : { hooks: [hook] });
  };

  add('UserPromptSubmit', null, { type: 'command', command: nodeCmd('capture.mjs', 'prompt'), async: true, timeout: 30 });
  add('Stop', null, { type: 'command', command: nodeCmd('capture.mjs', 'stop'), async: true, timeout: 60 });
  add('SessionEnd', null, { type: 'command', command: nodeCmd('capture.mjs', 'end'), async: true, timeout: 60 });
  add('SessionStart', 'startup|resume|clear|compact', { type: 'command', command: nodeCmd('inject.mjs'), timeout: 10 });

  writeFileSync(spath, JSON.stringify(settings, null, 2));

  if (!existsSync(configPath())) {
    writeFileSync(configPath(), JSON.stringify({
      enhance: true,
      enhanceModel: 'claude-haiku-4-5-20251001',
      enhanceIdleMinutes: 30,
      projectAliases: {},
    }, null, 2));
  }

  console.log(`Installed 4 hooks into ${spath} (backup saved to ${backups})`);
  console.log('Restart Claude Code sessions to pick them up. Uninstall anytime: node src/cli.mjs uninstall');
}

async function uninstall() {
  const spath = settingsPath();
  const settings = readJsonSafe(spath);
  if (!settings) { console.log(`No settings at ${spath}`); return; }
  const before = countRecallHooks(settings);
  stripRecallHooks(settings);
  writeFileSync(spath, JSON.stringify(settings, null, 2));
  console.log(`Removed ${before} Recall hook(s) from ${spath}. Data in ${dataDir()} is untouched.`);
}
