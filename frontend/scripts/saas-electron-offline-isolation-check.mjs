import fs from 'node:fs';
import path from 'node:path';

/**
 * SAAS / ELECTRON OFFLINE ISOLATION GUARD (SAAS_ELECTRON_ISOLATION_CONSTITUTION.md §2.8)
 *
 * Enforces that Cloud SaaS offline queues, provisional shifts, WAN circuit breakers,
 * Service Worker registrations, and `navigator.onLine` checks NEVER fire inside
 * Electron / Portable Self-Contained Desktop runtimes (where 90%+ of machines have
 * no internet and `navigator.onLine === false` while local PostgreSQL on 127.0.0.1 is live).
 */

const projectRoot = process.cwd();
const srcRoot = path.join(projectRoot, 'src');
const errors = [];

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(spec|test)\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// 1. Canonical runtime boundary helper must exist and export the 3 isolation gates
const runtimeEnvPath = path.join(srcRoot, 'lib/runtime-environment.ts');
if (!fs.existsSync(runtimeEnvPath)) {
  errors.push('CRITICAL: Missing src/lib/runtime-environment.ts isolation boundary module.');
} else {
  const content = fs.readFileSync(runtimeEnvPath, 'utf8');
  for (const fn of [
    'isElectronOrSelfContainedDesktop',
    'isCloudSaasOfflineEligible',
    'isCloudBrowserWanOffline',
  ]) {
    if (!content.includes(`export function ${fn}`)) {
      errors.push(`CRITICAL: src/lib/runtime-environment.ts must export ${fn}().`);
    }
  }
}

// 2. Zero raw `navigator.onLine` inside POS, Auth, App Shell, Settings API, Circuit Breaker, or main.tsx
const protectedScopes = [
  path.join(srcRoot, 'features/pos'),
  path.join(srcRoot, 'features/auth'),
  path.join(srcRoot, 'app'),
  path.join(srcRoot, 'lib/network-circuit-breaker.ts'),
  path.join(srcRoot, 'shared/api/settings.api.ts'),
  path.join(srcRoot, 'main.tsx'),
];

for (const target of protectedScopes) {
  const files = fs.existsSync(target) && fs.statSync(target).isDirectory() ? walkTsFiles(target) : [target];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const rel = path.relative(srcRoot, file).replaceAll('\\', '/');
    if (rel === 'lib/runtime-environment.ts') continue;
    const stripped = stripComments(fs.readFileSync(file, 'utf8'));
    if (/\bnavigator\.onLine\b/.test(stripped)) {
      errors.push(
        `CRITICAL: ${rel} uses raw navigator.onLine. Use isCloudBrowserWanOffline() / isElectronOrSelfContainedDesktop() from @/lib/runtime-environment so Electron desktop never treats missing internet as backend offline.`,
      );
    }
  }
}

// 3. Hard runtime guards on offline outbox & vault writers
const requiredGuards = [
  ['features/pos/lib/pos-offline-sync.ts', 'isElectronOrSelfContainedDesktop'],
  ['features/pos/lib/pos-offline-vault.ts', 'isElectronOrSelfContainedDesktop'],
  ['features/pos/hooks/usePosSaleMutation.ts', 'isCloudSaasOfflineEligible'],
  ['features/pos/components/pos-workspace/PosOpenShiftModal.tsx', 'isCloudSaasOfflineEligible'],
  ['features/pos/components/pos-workspace/pos-workspace-header/PosWorkspaceHeaderBadge.tsx', 'isElectronOrSelfContainedDesktop'],
  ['lib/network-circuit-breaker.ts', 'isElectronOrSelfContainedDesktop'],
  ['main.tsx', 'isElectronOrSelfContainedDesktop'],
];

for (const [relPath, token] of requiredGuards) {
  const fullPath = path.join(srcRoot, relPath);
  if (!fs.existsSync(fullPath)) {
    errors.push(`CRITICAL: Expected file missing: src/${relPath}`);
    continue;
  }
  const stripped = stripComments(fs.readFileSync(fullPath, 'utf8'));
  if (!stripped.includes(token)) {
    errors.push(`CRITICAL: src/${relPath} must enforce ${token} isolation guard.`);
  }
}

if (errors.length > 0) {
  console.error('[SAAS-ELECTRON OFFLINE ISOLATION GUARD FAILED]:');
  for (const err of errors) {
    console.error(` - ${err}`);
  }
  process.exit(1);
}

console.log('[SAAS-ELECTRON OFFLINE ISOLATION GUARD PASSED]: Electron desktop is strictly isolated from Cloud SaaS offline queues and navigator.onLine.');
