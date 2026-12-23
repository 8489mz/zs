// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- plain-Node ESM spec, see header.
// @ts-nocheck
/*
 * INV-VAN-TX-TAG-NEVER-DISPLAYED: the internal offline
 * idempotency key must never appear in a user-visible note. The
 * owner saw "[tx:van_col_<uuid>]" beside a collection receipt
 * number in the rep portal day log (live screenshot
 * 2026-12-23). Sale and field-collection writers appended the
 * tag to the note even though client_tx_id is persisted in its
 * own column and is the dedup authority; they no longer write
 * it. The damaged swap keeps storing the tag (its table has no
 * client_tx_id column, the tag is its durable dedup key) and
 * rows written before this fix still carry it, so every van
 * screen rendering a note strips it at display time through
 * stripInternalTxTag. Dedup lookups are untouched.
 *
 * HARNESS: source pins on the two writers and the five display
 * sites. RED: pre-fix both writers contained the literal
 * "[tx:${payload.clientTxId}]" append and no display site
 * stripped anything.
 *
 * Run with plain Node from `backend/` (NOT ts-node):
 *   `node test/critical/van-tx-tag-never-displayed.spec.ts`
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(__dirname, rel), 'utf8');

async function main(): Promise<void> {
  const collection = read(
    '../../src/modules/delivery-reps/services/van-collections-and-swaps/record-field-collection.slice.ts',
  );
  const sale = read('../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts');

  // 1. Neither writer appends the tag to the user-visible note.
  for (const [name, src] of [
    ['field collection', collection],
    ['field sale', sale],
  ] as const) {
    assert.ok(
      !src.includes('[tx:${payload.clientTxId}]'),
      `${name} writer must not append the [tx:...] tag to the note`,
    );
    assert.ok(src.includes('INV-VAN-TX-TAG-NEVER-DISPLAYED'), `${name} writer must cite the invariant`);
  }

  // 2. Dedup authority unchanged: both still persist client_tx_id.
  assert.ok(collection.includes('clientTxId: payload.clientTxId'), 'collection still persists client_tx_id');
  assert.ok(
    sale.includes('...(payload.clientTxId ? { client_tx_id: payload.clientTxId } : {})'),
    'sale still persists client_tx_id',
  );

  // 3. Every van display site strips the tag (legacy rows and
  // the damaged swap, whose stored tag is its dedup key).
  const displaySites = [
    '../../../frontend/src/features/delivery-reps/components/van-settle/collections-list.tsx',
    '../../../frontend/src/features/delivery-reps/components/VanTripsTab.tsx',
    '../../../frontend/src/features/delivery-reps/components/VanDamagedSwapsAdminTab.tsx',
    '../../../frontend/src/features/delivery-reps/components/VanFieldReturnsAdminTab.tsx',
    '../../../frontend/src/features/delivery-reps/components/van-financial-ledger/ledger-table.tsx',
  ];
  for (const site of displaySites) {
    assert.ok(read(site).includes('stripInternalTxTag('), `${site} must strip the internal tx tag at display`);
  }

  // 4. The strip helper itself removes the tag pattern.
  const util = read('../../../frontend/src/features/delivery-reps/utils/van-note-display.utils.ts');
  assert.ok(util.includes('\\[tx:'), 'strip helper must match the [tx:...] tag');

  console.log('van-tx-tag-never-displayed: all assertions passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
