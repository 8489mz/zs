/*
 * Hierarchical Project Maps CI Guard (Option B strict --check).
 *
 * Ensures docs/maps/ (Layer 0 index + 37 backend module cards + 40 frontend
 * feature cards) stays 100% synchronized with live source code via
 * scripts/generate-project-maps.mjs --check, stays compact (<= 65 lines per
 * card, <= 120 lines for Layer 0 index), carries zero volatile timestamps or
 * commit SHAs, and keeps scripts/pack-context.mjs operational.
 */

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const GENERATOR = path.join(REPO_ROOT, 'scripts', 'generate-project-maps.mjs');
const PACKER = path.join(REPO_ROOT, 'scripts', 'pack-context.mjs');
const MAPS_DIR = path.join(REPO_ROOT, 'docs', 'maps');
const INDEX_PATH = path.join(MAPS_DIR, 'README.md');
const BE_MODULES_DIR = path.join(REPO_ROOT, 'backend', 'src', 'modules');
const FE_FEATURES_DIR = path.join(REPO_ROOT, 'frontend', 'src', 'features');

function listDirs(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

async function main(): Promise<void> {
  assert.ok(fs.existsSync(GENERATOR), 'scripts/generate-project-maps.mjs must exist');
  assert.ok(fs.existsSync(PACKER), 'scripts/pack-context.mjs must exist');
  assert.ok(fs.existsSync(INDEX_PATH), 'docs/maps/README.md must exist');

  // 1. Strict byte-for-byte (LF-normalized) sync & zero-orphan check.
  try {
    execFileSync('node', [GENERATOR, '--check'], { cwd: REPO_ROOT, encoding: 'utf8' });
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; status?: number };
    assert.fail(
      `Project maps drift check failed (exit ${failed.status}). Run "npm run maps:update".\n${failed.stderr || failed.stdout || ''}`,
    );
  }

  // 2. Compactness & zero-volatility assertions on Layer 0 + Layer 1 cards.
  const indexText = fs.readFileSync(INDEX_PATH, 'utf8').replace(/\r\n/g, '\n');
  const indexLines = indexText.split('\n').length;
  assert.ok(indexLines <= 120, `docs/maps/README.md must stay compact (<= 120 lines, got ${indexLines})`);

  const beModules = listDirs(BE_MODULES_DIR);
  const feFeatures = listDirs(FE_FEATURES_DIR);

  for (const mod of beModules) {
    assert.ok(indexText.includes(`(backend/${mod}.md)`), `docs/maps/README.md must link backend/${mod}.md`);
    const cardPath = path.join(MAPS_DIR, 'backend', `${mod}.md`);
    const card = fs.readFileSync(cardPath, 'utf8').replace(/\r\n/g, '\n');
    const cardLines = card.split('\n').length;
    assert.ok(cardLines <= 65, `docs/maps/backend/${mod}.md exceeded compact cap (<= 65 lines, got ${cardLines})`);
    assert.ok(!/\b202\d-\d{2}-\d{2}\b/.test(card), `docs/maps/backend/${mod}.md must not embed volatile dates`);
  }

  for (const feat of feFeatures) {
    assert.ok(indexText.includes(`(frontend/${feat}.md)`), `docs/maps/README.md must link frontend/${feat}.md`);
    const cardPath = path.join(MAPS_DIR, 'frontend', `${feat}.md`);
    const card = fs.readFileSync(cardPath, 'utf8').replace(/\r\n/g, '\n');
    const cardLines = card.split('\n').length;
    assert.ok(cardLines <= 65, `docs/maps/frontend/${feat}.md exceeded compact cap (<= 65 lines, got ${cardLines})`);
    assert.ok(!/\b202\d-\d{2}-\d{2}\b/.test(card), `docs/maps/frontend/${feat}.md must not embed volatile dates`);
  }

  // 3. Verify pack-context.mjs executes cleanly and produces a valid compact pack.
  const statsOut = execFileSync(
    'node',
    [PACKER, '--be', 'sales', '--fe', 'pos', '--task', 'self-check', '--stats-only'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  const stats = JSON.parse(statsOut) as { lines: number; estimatedTokens: number; sections: string[] };
  assert.ok(stats.lines > 40 && stats.estimatedTokens > 200, 'pack-context.mjs must produce a non-empty scoped pack');
  assert.ok(
    stats.sections.includes('Backend Map: sales') && stats.sections.includes('Frontend Map: pos'),
    'pack-context.mjs must include requested backend and frontend cards',
  );

  console.log(
    `project maps checks passed (${beModules.length} BE + ${feFeatures.length} FE cards, index=${indexLines}L, pack-context OK)`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
