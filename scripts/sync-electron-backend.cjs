#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const backendRoot = path.join(repoRoot, 'backend');
const electronBackendRoot = path.join(repoRoot, 'frontend', 'electron', 'backend');

// Clean up old PGLite bundled backend files if they exist
const filesToRemove = [
  'index.js',
  'index1.js',
  'initdb.wasm',
  'pglite.wasm',
  'worker.js',
  'test-db.js',
  'test-db2.js',
  'test-pglite.js'
];

filesToRemove.forEach(file => {
  const filePath = path.join(electronBackendRoot, file);
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
    console.log(`Removed legacy PGLite file: ${file}`);
  }
});

const { execSync } = require('child_process');

// 1. Build backend to ensure fresh compilation
console.log('[sync-electron-backend] Compiling fresh NestJS backend...');
execSync('npm run build', { cwd: backendRoot, stdio: 'inherit' });

// 2. Copy compiled NestJS backend, package.json, and node_modules
const copies = [
  { source: path.join(backendRoot, 'dist'), target: path.join(electronBackendRoot, 'dist') },
  { source: path.join(backendRoot, 'package.json'), target: path.join(electronBackendRoot, 'package.json') },
  { source: path.join(backendRoot, 'node_modules'), target: path.join(electronBackendRoot, 'node_modules') },
];

for (const { source, target } of copies) {
  if (!fs.existsSync(source)) {
    throw new Error(`Electron backend source missing: ${source}. Refusing a partial customer build.`);
  }

  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(source, target, { recursive: true, force: true });
  console.log(`Copied ${source} -> ${target}`);
}

// 3. Explicitly verify critical dist subdirectories to protect against Windows partial copy/lock issues
const distTarget = path.join(electronBackendRoot, 'dist');
const distSource = path.join(backendRoot, 'dist');
const criticalSubDirs = ['config', 'common', 'core', 'database', 'modules'];
for (const subDir of criticalSubDirs) {
  const targetSub = path.join(distTarget, subDir);
  const sourceSub = path.join(distSource, subDir);
  if (!fs.existsSync(targetSub) && fs.existsSync(sourceSub)) {
    fs.cpSync(sourceSub, targetSub, { recursive: true, force: true });
    console.log(`[REPAIR] Force-copied missing subdirectory: ${subDir}`);
  }
}
// 4. Prune devDependencies + maps/d.ts from the staged copy (size).
execSync(`node "${path.join(__dirname, 'prune-desktop-runtime.cjs')}" "${electronBackendRoot}"`, { stdio: 'inherit' });
console.log('[sync-electron-backend] Backend sync verified successfully.');
