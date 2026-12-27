/**
 * INV-ADJUSTMENT-RESPONSE-AFTER-COMMIT: the movement list in an
 * adjustment response is read after the adjustment commits, so it holds
 * the row that adjustment wrote.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { bootInventoryFlow, purchasePayload } from '../helpers/inventory-flow-harness';

async function main(): Promise<void> {
  const flow = await bootInventoryFlow('EGP', 'adjust-response');
  const productId = await flow.createProduct('adjusted');
  await flow.purchases.createPurchase(purchasePayload(flow, productId, 5, 10), flow.auth);

  // PGlite has one connection: a pool read inside the transaction never returns.
  const timer = setTimeout(() => {
    console.error('the adjustment did not return: the movement list was read inside its transaction');
    process.exit(1);
  }, 60_000);
  const response = (await flow.adjustments.createInventoryAdjustment(
    { actionType: 'add', productId, locationId: flow.storeId, qty: 2, reason: 'spec' } as never,
    flow.auth,
  )) as { stockMovements: Array<Record<string, unknown>> };
  clearTimeout(timer);

  const added = response.stockMovements.filter(
    (row) => String(row.productId) === String(productId) && Number(row.qty) === 2,
  );
  assert.equal(added.length, 1, `the new movement is in the response: ${JSON.stringify(response.stockMovements[0])}`);
  await flow.db.destroy();
  console.log('PASS inventory-adjustment-response');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
