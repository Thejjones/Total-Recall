#!/usr/bin/env node
// SessionStart hook — the ONLY synchronous hook Recall registers.
// Reads one pre-built local file and prints JSON. Internal watchdog guarantees
// exit within 1500ms no matter what; every failure path is a silent exit 0.
import { readFileSync, statSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { contextDir, projectSlug, dataDir } from '../lib/paths.mjs';

if (process.env.RECALL_SKIP) process.exit(0);

const WATCHDOG_MS = Number(process.env.RECALL_INJECT_WATCHDOG_MS || 1500);
const STALE_DAYS = 30;
const MAX_BYTES = 64 * 1024;

// Not unref'ed: this is the hard ceiling on our time on the session's clock.
const watchdog = setTimeout(() => process.exit(0), WATCHDOG_MS);

function finish() {
  clearTimeout(watchdog);
  process.exit(0);
}

// Prefer the hook payload's cwd; fall back to process.cwd() if stdin is slow/absent.
const stdinTimer = setTimeout(() => run(process.cwd()), 400);
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  clearTimeout(stdinTimer);
  let cwd = process.cwd();
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (input.cwd) cwd = input.cwd;
  } catch { /* use process.cwd() */ }
  run(cwd);
});
process.stdin.on('error', () => { clearTimeout(stdinTimer); run(process.cwd()); });

// test shim: simulate a wedged inject to prove the watchdog wins
if (process.env.RECALL_INJECT_DELAY_MS) {
  const spin = Date.now() + Number(process.env.RECALL_INJECT_DELAY_MS);
  setInterval(() => { if (Date.now() > spin) process.exit(0); }, 100);
}

let ran = false;
function run(cwd) {
  if (ran) return;
  ran = true;
  if (process.env.RECALL_INJECT_DELAY_MS) return; // wedged-mode test: let the watchdog decide
  try {
    const slug = projectSlug(cwd);
    const file = join(contextDir(), `${slug}.md`);
    const st = statSync(file);
    if (Date.now() - st.mtimeMs > STALE_DAYS * 86_400_000) finish();
    let text = readFileSync(file, 'utf8');
    if (text.length > MAX_BYTES) text = text.slice(0, MAX_BYTES) + '\n…(truncated)';
    if (text.trim()) {
      // audit trail: proves memory actually reached a session (read via
      // `status` / the dashboard). Best-effort — never blocks injection.
      try {
        const logDir = join(dataDir(), 'logs');
        mkdirSync(logDir, { recursive: true });
        appendFileSync(join(logDir, 'inject.log'), `${new Date().toISOString()} ${slug} ${text.length}B\n`);
      } catch { /* logging is optional */ }
      // process.exit() must wait for the pipe write to flush — stdout writes
      // are async on Windows and exiting early truncates the payload to zero
      // (found in live verification 2026-07-12). The watchdog still caps us.
      process.stdout.write(JSON.stringify({
        continue: true,
        suppressOutput: true,
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: text,
        },
      }), () => finish());
      return;
    }
  } catch { /* no memory yet — start instantly with nothing */ }
  finish();
}
