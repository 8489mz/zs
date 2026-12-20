#!/usr/bin/env node
/**
 * Prune a staged desktop backend tree before packaging: remove devDependencies
 * from node_modules and strip source maps / type declarations / tests that
 * only bloat the installer. Usage: node scripts/prune-desktop-runtime.cjs <stagedDir>
 */
const fs = require('fs');
const path = require('path');

function pruneTree(dir, stats) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'migrations') continue; // shipped migration files stay intact
      if (['__tests__', 'test', 'tests', 'doc', 'docs', 'examples'].includes(entry.name)) {
        fs.rmSync(full, { recursive: true, force: true });
        stats.dirs += 1;
        continue;
      }
      pruneTree(full, stats);
    } else if (/\.(map|d\.ts)$/.test(entry.name) || /\.spec\.(js|cjs|mjs)$/.test(entry.name)) {
      fs.rmSync(full, { force: true });
      stats.files += 1;
    }
  }
}

function main() {
  const stagedDir = process.argv[2];
  if (!stagedDir || !fs.existsSync(stagedDir)) {
    console.error('Usage: prune-desktop-runtime.cjs <stagedDir>');
    process.exit(1);
  }
  const stats = { files: 0, dirs: 0, devDeps: 0 };
  // Remove devDependencies from staged node_modules (backend/package.json is truth).
  try {
    const backendPkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'backend', 'package.json'), 'utf8'));
    const nodeModules = path.join(stagedDir, 'node_modules');
    for (const dep of Object.keys(backendPkg.devDependencies || {})) {
      const depDir = path.join(nodeModules, dep);
      if (fs.existsSync(depDir)) {
        fs.rmSync(depDir, { recursive: true, force: true });
        stats.devDeps += 1;
      }
    }
  } catch (error) {
    console.warn('[prune-desktop-runtime] devDeps prune skipped:', error.message);
  }
  pruneTree(stagedDir, stats);
  console.log(
    `[prune-desktop-runtime] removed ${stats.devDeps} devDeps, ${stats.files} map/d.ts/spec files, ${stats.dirs} test/doc dirs from ${stagedDir}`,
  );
}

main();
