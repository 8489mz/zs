/**
 * INV-WAC-INVENTORY-NO-DRIFT: one product through a mixed sequence on
 * the real schema and services. After every step: global stock = sum
 * of location balances = sum of movements; quantity x WAC matches the
 * GL inventory account within one minor unit (or the pinned amount);
 * every journal balances. Runs with a 2-decimal and a 3-decimal
 * currency.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import {
  CARTON,
  bootInventoryFlow,
  purchasePayload,
  salePayload,
  type InventoryFlow,
} from '../helpers/inventory-flow-harness';

async function run(currency: 'EGP' | 'KWD'): Promise<void> {
  const flow: InventoryFlow = await bootInventoryFlow(currency);
  const minorUnit = currency === 'KWD' ? 0.001 : 0.01;
  const productId = await flow.createProduct(`${currency} item`);
  const seen: string[] = [];

  const step = async (name: string, expectedQty: number): Promise<void> => {
    const m = await flow.measure(productId);
    assert.equal(m.globalQty, expectedQty, `${currency} ${name}: global quantity`);
    assert.equal(Number(m.locationSum.toFixed(3)), expectedQty, `${currency} ${name}: location balances`);
    assert.equal(Number(m.movementSum.toFixed(3)), expectedQty, `${currency} ${name}: movements`);
    const gap = Number((m.globalQty * m.wac - m.inventoryBalance).toFixed(6));
    seen.push(`${name}: qty ${m.globalQty} wac ${m.wac} gl ${m.inventoryBalance} gap ${gap}`);
    assert.ok(Math.abs(gap) <= minorUnit + 1e-9, `${currency} ${name}: valuation gap ${gap}\n${seen.join('\n')}`);
    await flow.assertJournalsBalance(`${currency} ${name}`);
  };

  // 10 cartons at 120.00 = 120 pieces at 10.00.
  await flow.purchases.createPurchase(purchasePayload(flow, productId, 10, 120, true), flow.auth);
  await step('purchase in cartons', 120);

  await flow.purchases.createPurchase(purchasePayload(flow, productId, 30, 13.35), flow.auth);
  const piecePurchaseId = await flow.latestId('purchases');
  await step('purchase in pieces at another price', 150);

  await flow.sales.createSale(salePayload(flow, productId, 7), flow.auth);
  await step('sale by piece', 143);

  await flow.sales.createSale(salePayload(flow, productId, 2, true), flow.auth);
  const cartonSaleId = await flow.latestId('sales');
  await step('sale by carton', 119);

  await flow.returns.createReturn(
    { type: 'sale', invoiceId: cartonSaleId, refundMethod: 'card', items: [{ productId, qty: 1 }] } as never,
    flow.auth,
  );
  await step('sale return of one carton', 131);

  await flow.returns.createReturn(
    { type: 'purchase', invoiceId: piecePurchaseId, items: [{ productId, qty: 10 }] } as never,
    flow.auth,
  );
  await step('purchase return', 121);

  await flow.purchases.createPurchase(purchasePayload(flow, productId, 3, 161.99, true), flow.auth);
  await step('purchase to be cancelled', 121 + 3 * CARTON);
  await flow.purchases.cancelPurchase(await flow.latestId('purchases'), 'spec', flow.auth);
  await step('cancelled purchase', 121);

  await flow.transfers.createStockTransfer(
    { fromLocationId: flow.storeId, toLocationId: flow.backId, items: [{ productId, qty: 24 }] } as never,
    flow.auth,
  );
  const transferId = await flow.latestId('stock_transfers');
  const line = await flow.db
    .selectFrom('stock_transfer_items')
    .select('id')
    .where('tenant_id', '=', flow.tenantId)
    .where('transfer_id', '=', transferId)
    .executeTakeFirstOrThrow();
  await flow.transfers.receiveStockTransfer(transferId, flow.auth, {
    items: [{ itemId: Number(line.id), receivedQty: 24 }],
  });
  await step('transfer between locations', 121);

  await flow.adjustments.createInventoryAdjustment(
    {
      productId,
      actionType: 'deduct',
      qty: 3,
      reason: 'count difference',
      locationId: flow.backId,
      branchId: flow.branchId,
    } as never,
    flow.auth,
  );
  await step('count adjustment', 118);

  console.log(`wac-inventory-drift ${currency}: ${seen.length} steps — PASS\n  ${seen.join('\n  ')}`);
  await flow.db.destroy();
}

async function main(): Promise<void> {
  await run('EGP');
  await run('KWD');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
