/*
 * Prompt 9 [F5] POS offline: IndexedDB is the primary source of truth
 * with awaited writes, queue mutations run under a cross-tab lock, and
 * the cashier path uses the durable enqueue (never blocked, never a
 * sale reported saved before it is durable).
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const fe = (rel: string) => read(`../../../frontend/src/${rel}`);

function main(): void {
  const sync = fe('features/pos/lib/pos-offline-sync.ts');
  assert.ok(sync.includes('withOfflineQueueLock'), 'cross-tab queue lock exists');
  assert.ok(sync.includes('navigator') && sync.includes('locks.request'), 'Web Locks used when available');
  assert.ok(sync.includes('enqueueOfflineSaleDurable'), 'durable enqueue exists');
  const durable = sync.slice(sync.indexOf('enqueueOfflineSaleDurable'), sync.indexOf('removeOfflineSaleDurable'));
  assert.ok(durable.includes('await persistOfflineSaleToVaultIdb'), 'IDB write awaited before success');
  assert.ok(durable.includes('withOfflineQueueLock'), 'enqueue under cross-tab lock');
  const hydrate = sync.slice(
    sync.indexOf('hydrateOfflineQueueFromVault'),
    sync.indexOf('getPendingOfflineSoldQuantities'),
  );
  assert.ok(hydrate.includes('IDB rows win') || hydrate.includes('byId.set(row.id, row)'), 'IDB wins over LS mirror');
  assert.ok(sync.includes('removeOfflineSaleDurable') && sync.includes('updateOfflineSaleStatusDurable'));

  const mutation = fe('features/pos/hooks/usePosSaleMutation.ts');
  assert.ok(mutation.includes('await enqueueOfflineSaleDurable'), 'cashier sale path awaits durable enqueue');
  assert.ok(!mutation.includes('enqueueOfflineSale('), 'no fire-and-forget enqueue on sale path');

  const replay = fe('features/pos/hooks/usePosOfflineSync.ts');
  assert.ok(replay.includes('await removeOfflineSaleDurable'), 'replay removes durably');
  assert.ok(replay.includes('await updateOfflineSaleStatusDurable'), 'replay status writes durably');
  assert.ok(replay.includes('runWithCrossTabSyncLock'), 'replay cross-tab lock retained');
  console.log('prompt9-pos-offline-sync.spec: ok');
}

main();
