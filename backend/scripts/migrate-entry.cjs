#!/usr/bin/env node
/**
 * Migration entry point (DEPLOY-14): run migrations from the
 * BUILT JavaScript when a staged dist is available, instead of
 * paying ts-node over ~490 TypeScript migration files on every
 * deploy (78s of the 95-100s maintenance window).
 *
 * Usage: node scripts/migrate-entry.cjs up|down|list
 * (npm scripts migration:run / migration:revert / migration:list
 * keep their names and pass through here.)
 *
 * Built path is used only when ALL of these hold:
 *   - ZS_MIGRATE_FROM_JS is not '0' (default on; '0' is the
 *     no-code-change rollback to ts-node),
 *   - ZS_MIGRATE_DIST points at a dist directory, and
 *   - <dist>/database/migrate.js exists inside it.
 * Otherwise ts-node runs exactly as before. The fallback is
 * load-bearing, not cosmetic: after a swap the staged dist is
 * gone, and migration:revert (down) during a rollback must
 * still work from source.
 *
 * The chosen engine and its reason print to STDERR only.
 * stdout and the exit code pass through unchanged: the deploy
 * script counts ': applied' lines on stdout.
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const command = process.argv[2] || 'up';
if (!['up', 'down', 'list'].includes(command)) {
  process.stderr.write(`migrate-entry: unknown command '${command}' (expected up|down|list)\n`);
  process.exit(1);
}

// backend/ is this script's parent directory; the migration
// runner loads .env via dotenv relative to cwd, so cwd is
// pinned to backend/ for both engines.
const backendDir = path.resolve(__dirname, '..');

function run(file, args, env, label) {
  process.stderr.write(`migrate-entry: engine=${label} command=${command}\n`);
  const result = spawnSync(file, args, {
    cwd: backendDir,
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    process.stderr.write(`migrate-entry: failed to start ${label}: ${result.error.message}\n`);
    process.exit(1);
  }
  if (result.signal) {
    process.stderr.write(`migrate-entry: ${label} killed by ${result.signal}\n`);
    process.exit(1);
  }
  process.exit(result.status === null ? 1 : result.status);
}

const fromJs = process.env.ZS_MIGRATE_FROM_JS;
const distDir = process.env.ZS_MIGRATE_DIST || '';
const builtEntry = distDir ? path.join(distDir, 'database', 'migrate.js') : '';

if (fromJs === '0') {
  process.stderr.write('migrate-entry: ZS_MIGRATE_FROM_JS=0, using ts-node\n');
} else if (!distDir) {
  process.stderr.write('migrate-entry: ZS_MIGRATE_DIST unset, using ts-node\n');
} else if (!fs.existsSync(builtEntry)) {
  process.stderr.write(`migrate-entry: ${builtEntry} missing, using ts-node\n`);
} else {
  // The staged dist sits outside backend/, so package imports
  // (dotenv, kysely, pg, zod) cannot resolve by walking up:
  // NODE_PATH points at the live backend/node_modules.
  const nodeModules = path.join(backendDir, 'node_modules');
  const env = { ...process.env };
  env.NODE_PATH = env.NODE_PATH ? `${nodeModules}${path.delimiter}${env.NODE_PATH}` : nodeModules;
  run(process.execPath, [builtEntry, command], env, 'built-js');
}

// ts-node fallback: identical to the pre-DEPLOY-14 npm scripts.
const tsNodeBin = path.join(backendDir, 'node_modules', '.bin', 'ts-node');
if (fs.existsSync(tsNodeBin)) {
  run(tsNodeBin, ['src/database/migrate.ts', command], { ...process.env }, 'ts-node');
} else {
  run('ts-node', ['src/database/migrate.ts', command], { ...process.env }, 'ts-node');
}
