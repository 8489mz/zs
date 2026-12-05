// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- plain Node ESM spec, see header.
// @ts-nocheck
/*
 * Stock-count screen protection (INV-STOCK-COUNT-LEAVE-PROTECTION).
 *
 * Source pins: unsaved counted data blocks in-app navigation away
 * from the count section behind the existing confirmation dialog,
 * browser close/reload warns, the draft persists and restores, and
 * it clears only on successful submit or explicit confirmed discard.
 *
 * Run with plain Node from backend/:
 *   node test/critical/stock-count-leave-protection.spec.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');

async function main(): Promise<void> {
  const hook = read('../../../frontend/src/features/inventory/hooks/useStockCountLeaveProtection.ts');
  const draft = read('../../../frontend/src/features/inventory/lib/stock-count-draft.ts');
  const state = read('../../../frontend/src/features/inventory/hooks/useInventoryWorkspaceState.ts');
  const composer = read('../../../frontend/src/features/inventory/components/sections/InventoryComposerCards.tsx');
  const mutations = read('../../../frontend/src/features/inventory/hooks/useInventoryWorkspaceMutations.ts');
  const workspace = read('../../../frontend/src/features/inventory/components/InventoryWorkspace.tsx');

  assert.ok(hook.includes('useBlocker'), 'in-app navigation away must be blocked for confirmation');
  assert.ok(hook.includes('systemConfirm'), 'confirmation must use the existing dialog');
  assert.ok(!hook.includes('window.confirm'), 'native confirm must never be used');
  assert.ok(hook.includes('beforeunload'), 'browser close/reload must warn while dirty');
  assert.ok(draft.includes("managerPin: ''"), 'the manager PIN must never persist in the draft');
  assert.ok(state.includes('loadStockCountDraft'), 'count form and items must restore from the draft');
  assert.ok(composer.includes('saveStockCountDraft'), 'the composer must persist the draft on change');
  assert.ok(composer.includes('countTypeEffectSeenRef'), 'mount must not wipe a restored draft');
  assert.ok(composer.includes('handleDiscardCount'), 'explicit discard must exist');
  assert.ok(mutations.includes('clearStockCountDraft'), 'successful submit must clear the draft');
  assert.ok(workspace.includes('confirmLeaveStockCount'), 'switching away from the composer must confirm while dirty');

  const invariants = read('../../../ARCHITECTURE_INVARIANTS.md');
  const invCount = (invariants.match(/INV-STOCK-COUNT-LEAVE-PROTECTION/g) || []).length;
  assert.equal(invCount, 1, 'INV-STOCK-COUNT-LEAVE-PROTECTION must appear exactly once in ARCHITECTURE_INVARIANTS.md');

  console.log('stock-count-leave-protection: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
