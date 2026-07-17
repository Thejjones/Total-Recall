#!/usr/bin/env node
// Capture hook for UserPromptSubmit ("prompt"), Stop ("stop"), SessionEnd ("end").
// Registered with async:true — Claude Code never waits for this process.
// Contract regardless: exit 0 always, never open a socket, bounded lifetime.
import { writeQueueEvent, projectSlug } from '../lib/paths.mjs';
import { runIndexerPass } from '../lib/indexer.mjs';

const kind = process.argv[2]; // prompt | stop | end
const STDIN_DEADLINE_MS = 2000;

// Set for claude subprocesses Recall itself spawns (enhancer), and available
// to users as a global off-switch. Prevents self-capture feedback loops.
if (process.env.RECALL_SKIP) process.exit(0);

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString('utf8')), STDIN_DEADLINE_MS);
    timer.unref?.();
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
  });
}

async function main() {
  if (!['prompt', 'stop', 'end'].includes(kind)) return;
  let input = {};
  try { input = JSON.parse(await readStdin()); } catch { input = {}; }
  const cwd = input.cwd || process.cwd();
  const ev = {
    kind,
    ts: new Date().toISOString(),
    sessionId: String(input.session_id || 'unknown'),
    project: projectSlug(cwd),
    cwd,
    payload: {
      prompt: kind === 'prompt' ? String(input.prompt || '').slice(0, 10_000) : undefined,
      transcript_path: input.transcript_path,
      last_assistant_message: kind === 'stop' ? String(input.last_assistant_message || '').slice(0, 10_000) : undefined,
      reason: input.reason,
    },
  };
  writeQueueEvent(ev);
  // Opportunistic compaction in this same process — no extra spawns. Self-deadlined;
  // whatever doesn't fit is picked up by the next hook's pass.
  await runIndexerPass({ deadlineMs: kind === 'prompt' ? 3000 : 20_000 });
}

// absolute lifetime cap so a bug here can never linger in the process table
const lifeCap = setTimeout(() => process.exit(0), 45_000);
lifeCap.unref?.();

main().catch(() => {}).finally(() => process.exit(0));
