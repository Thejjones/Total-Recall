#!/usr/bin/env node
// Builds dist/total-recall.mcpb — a one-click Claude Desktop extension bundle.
// The server is dependency-free, so the bundle is just manifest + src tree
// (no node_modules; Claude Desktop ships its own Node runtime, and the
// storage ladder degrades gracefully if that runtime lacks node:sqlite).
import { mkdirSync, rmSync, cpSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = require(join(ROOT, 'package.json'));
const STAGE = join(ROOT, 'dist', 'mcpb-stage');
const OUT = join(ROOT, 'dist', 'total-recall.mcpb');

const manifest = {
  manifest_version: '0.3',
  name: 'total-recall',
  display_name: 'Total Recall',
  version: pkg.version,
  description: 'Persistent local memory for Claude. Search past Claude Code sessions, store durable facts, and share one private memory store across Claude Desktop and Claude Code — no servers, no cloud, everything stays in ~/.recall on this machine.',
  author: { name: 'Thejjones' },
  server: {
    type: 'node',
    entry_point: 'src/mcp-server.mjs',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/src/mcp-server.mjs'],
    },
  },
};

rmSync(join(ROOT, 'dist'), { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
writeFileSync(join(STAGE, 'manifest.json'), JSON.stringify(manifest, null, 2));
cpSync(join(ROOT, 'src'), join(STAGE, 'src'), { recursive: true });

// zip the stage (PowerShell on Windows, zip elsewhere), then rename to .mcpb
const zipPath = OUT.replace(/\.mcpb$/, '.zip');
if (process.platform === 'win32') {
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Compress-Archive -Path "${STAGE}\\*" -DestinationPath "${zipPath}" -Force`,
  ], { windowsHide: true });
} else {
  execFileSync('zip', ['-qr', zipPath, '.'], { cwd: STAGE });
}
renameSync(zipPath, OUT);
rmSync(STAGE, { recursive: true, force: true });
if (!existsSync(OUT)) throw new Error('bundle not produced');
console.log(`Built ${OUT}`);
console.log('Install: Claude Desktop -> Settings -> Extensions -> drag the .mcpb in (or double-click it).');
