#!/usr/bin/env node
// Service-worker precache guard (2026-12-23 offline-refresh dinosaur).
//
// The live sw.js once precached only 3 entries: an npm override forced
// minimatch 11 onto glob 11 (workbox-build), whose wildcard patterns then
// matched zero files, so index.html was missing from the precache and
// createHandlerBoundToURL('/index.html') threw during worker evaluation —
// the worker never installed and every offline refresh showed the
// browser's dinosaur page, while the registration error was swallowed.
//
// This guard runs against the built dist/ (chained into qa:perf:dist,
// which ci-full runs) and fails unless the generated worker precaches:
//   - index.html (the navigation fallback target),
//   - the main entry JS and CSS referenced by dist/index.html,
//   - the VanSalesMobilePage chunk (the rep portal must open offline),
//   - a sensible minimum number of entries overall.
// If this fails, fix the precache generation (glob/minimatch versions,
// globPatterns) — never lower the floor to make it pass.
//
// PIN WARNING (owner decision 2026-12-23): the minimatch overrides in
// frontend/package.json and backend/package.json are pinned inside the
// major each consumer declares (9.0.9 / 10.2.6) ON PURPOSE. Do NOT
// raise them across a major (e.g. to minimatch 11) without upgrading
// glob/workbox-build to versions that declare that major AND proving
// the precache with this guard on a real build — that exact raise is
// what silently emptied the precache and killed offline operation.
// No big library upgrade for minimatch 11 compatibility in this batch.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const MIN_PRECACHE_ENTRIES = 100;

const failures = [];
const fail = (message) => failures.push(message);

const swPath = path.join(distDir, 'sw.js');
const indexPath = path.join(distDir, 'index.html');
if (!existsSync(swPath)) fail(`dist/sw.js is missing — the service worker was not generated`);
if (!existsSync(indexPath)) fail(`dist/index.html is missing — the build output is incomplete`);

if (failures.length === 0) {
  const sw = readFileSync(swPath, 'utf8');
  const indexHtml = readFileSync(indexPath, 'utf8');

  // Workbox generateSW emits precache entries as {url:"...",revision:...}
  // (quotes may be single or double depending on the minifier).
  const precached = new Set();
  for (const match of sw.matchAll(/url\s*:\s*["']([^"']+)["']/g)) {
    precached.add(match[1].replace(/^\//, ''));
  }

  if (precached.size < MIN_PRECACHE_ENTRIES) {
    fail(
      `dist/sw.js precaches only ${precached.size} entries (minimum ${MIN_PRECACHE_ENTRIES}) — ` +
        `the precache glob matched almost nothing; check glob/minimatch versions in the lockfile`,
    );
  }
  if (!precached.has('index.html')) {
    fail(
      `dist/sw.js does not precache index.html — createHandlerBoundToURL('/index.html') ` +
        `throws during worker evaluation and the worker never installs`,
    );
  }

  // Main entry assets are whatever dist/index.html itself references.
  const entryAssets = new Set();
  for (const match of indexHtml.matchAll(/(?:src|href)\s*=\s*["']([^"']+\.(?:js|css))["']/g)) {
    entryAssets.add(match[1].replace(/^\//, ''));
  }
  const entryJs = [...entryAssets].filter((asset) => asset.endsWith('.js'));
  const entryCss = [...entryAssets].filter((asset) => asset.endsWith('.css'));
  if (entryJs.length === 0) fail('dist/index.html references no entry JS asset');
  if (entryCss.length === 0) fail('dist/index.html references no entry CSS asset');
  for (const asset of entryAssets) {
    if (!precached.has(asset)) {
      fail(`dist/sw.js does not precache the entry asset ${asset} referenced by index.html`);
    }
  }

  const vanChunk = [...precached].find((url) => /VanSalesMobilePage[^/]*\.js$/.test(url));
  if (!vanChunk) {
    fail('dist/sw.js does not precache a VanSalesMobilePage chunk — /van-sales cannot open offline');
  }

  if (failures.length === 0) {
    console.log(
      `sw-precache-check: OK — ${precached.size} precache entries, index.html + ` +
        `${entryAssets.size} entry assets + ${vanChunk} precached`,
    );
  }
}

if (failures.length > 0) {
  for (const message of failures) console.error(`[sw-precache] ${message}`);
  process.exit(1);
}
