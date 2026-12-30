/**
 * INV-DOCUMENT-UNIT-MULTIPLIER-VERIFIED (purchases): the stored
 * product unit decides the multiplier of a purchase or purchase order
 * line. A line a document already carries keeps its stored multiplier;
 * only new or changed lines are read against today's units.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { sql } from 'kysely';
import { bootInventoryFlow, insertRow, type InventoryFlow } from '../helpers/inventory-flow-harness';
import { PurchaseRfqsService } from '../../src/modules/purchases/services/purchase-rfqs.service';
import { PurchaseOrdersService } from '../../src/modules/purchases/services/purchase-orders.service';

const ARABIC = /[؀-ۿ]/;

function refusal(code: string) {
  return (error: any) => {
    assert.equal(error.code, code, error.message);
    assert.match(String(error.message), ARABIC);
    return true;
  };
}

let invoiceSeq = 0;
function payload(flow: InventoryFlow, items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return {
    supplierId: flow.supplierId,
    paymentType: 'credit',
    supplierInvoiceNo: `UNIT-INV-${++invoiceSeq}`,
    confirmedDuplicateWarning: true,
    branchId: flow.branchId,
    locationId: flow.storeId,
    items,
    ...extra,
  } as never;
}

async function main(): Promise<void> {
  const flow = await bootInventoryFlow('EGP', 'unit-authority');
  const scope = { tenant_id: flow.tenantId, account_id: flow.accountId };

  const count = async (table: string): Promise<number> =>
    Number(
      (
        await sql<{
          n: string;
        }>`SELECT COUNT(*) AS n FROM ${sql.table(table)} WHERE tenant_id = ${flow.tenantId}`.execute(flow.db)
      ).rows[0].n,
    );
  const lastLine = async (table: 'purchase_items' | 'purchase_order_items') => {
    const row = (
      await sql<{ unit_name: string | null; unit_multiplier: string }>`
        SELECT unit_name, unit_multiplier FROM ${sql.table(table)}
        WHERE tenant_id = ${flow.tenantId} ORDER BY id DESC LIMIT 1`.execute(flow.db)
    ).rows[0];
    return { unitName: row.unit_name, multiplier: Number(row.unit_multiplier) };
  };
  const setCarton = (productId: number, multiplier: number) =>
    sql`UPDATE product_units SET multiplier = ${multiplier}
        WHERE tenant_id = ${flow.tenantId} AND product_id = ${productId} AND name = 'كرتونة'`.execute(flow.db);

  // Absent multiplier: the stored one.
  const first = await flow.createProduct('first');
  await flow.purchases.createPurchase(
    payload(flow, [{ productId: first, qty: 10, cost: 120, unitName: 'كرتونة' }]),
    flow.auth,
  );
  assert.deepEqual(await lastLine('purchase_items'), { unitName: 'كرتونة', multiplier: 12 });
  assert.equal((await flow.measure(first)).globalQty, 120);
  assert.equal((await flow.measure(first)).wac, 10);

  // A different multiplier is refused and nothing is written.
  const before = await count('purchases');
  for (const unitMultiplier of [1, 24]) {
    await assert.rejects(
      flow.purchases.createPurchase(
        payload(flow, [{ productId: first, qty: 1, cost: 130, unitName: 'كرتونة', unitMultiplier }]),
        flow.auth,
      ),
      refusal('DOCUMENT_UNIT_CHANGED'),
    );
  }
  await assert.rejects(
    flow.purchases.createPurchase(
      payload(flow, [{ productId: first, qty: 1, cost: 10, unitName: 'شيكارة', unitMultiplier: 5 }]),
      flow.auth,
    ),
    refusal('UNKNOWN_DOCUMENT_UNIT'),
  );
  assert.equal(await count('purchases'), before);
  assert.equal((await flow.measure(first)).globalQty, 120);

  // An unknown label at 1 is the base piece and keeps its label.
  await flow.purchases.createPurchase(
    payload(flow, [{ productId: first, qty: 2, cost: 11, unitName: 'شيكارة', unitMultiplier: 1 }]),
    flow.auth,
  );
  assert.deepEqual(await lastLine('purchase_items'), { unitName: 'شيكارة', multiplier: 1 });
  assert.equal((await flow.measure(first)).globalQty, 122);

  // A service line posts no stock: multiplier 1, never refused.
  const serviceId = await insertRow(flow.db, 'products', {
    ...scope,
    name: 'service',
    item_type: 'service',
    retail_price: 0,
    wholesale_price: 0,
    cost_price: 0,
    stock_qty: 0,
    is_active: true,
  });
  await flow.purchases.createPurchase(
    payload(flow, [{ productId: serviceId, qty: 1, cost: 50, unitName: 'زيارة', unitMultiplier: 7 }]),
    flow.auth,
  );
  assert.equal((await lastLine('purchase_items')).multiplier, 1);

  // Edit: a carried line stays valid after the product's unit changed.
  const edited = await flow.createProduct('edited');
  await flow.purchases.createPurchase(
    payload(flow, [{ productId: edited, qty: 2, cost: 120, unitName: 'كرتونة' }]),
    flow.auth,
  );
  const purchaseId = await flow.latestId('purchases');
  // Posted documents are immutable; the edit route serves the other statuses.
  await sql`UPDATE purchases SET status = 'received' WHERE tenant_id = ${flow.tenantId} AND id = ${purchaseId}`.execute(
    flow.db,
  );
  await setCarton(edited, 24);
  const editPayload = (line: Record<string, unknown>) =>
    payload(flow, [{ productId: edited, qty: 3, cost: 120, locationId: flow.storeId, ...line }], {
      editReason: 'spec',
    });
  await flow.purchases.updatePurchase(purchaseId, editPayload({ unitName: 'كرتونة', unitMultiplier: 12 }), flow.auth);
  assert.equal((await lastLine('purchase_items')).multiplier, 12);
  assert.equal((await flow.measure(edited)).globalQty, 36);
  await flow.purchases.updatePurchase(purchaseId, editPayload({ unitName: 'كرتونة' }), flow.auth);
  assert.equal((await flow.measure(edited)).globalQty, 36, 'absent multiplier keeps the stored line');
  await assert.rejects(
    flow.purchases.updatePurchase(purchaseId, editPayload({ unitName: 'كرتونة', unitMultiplier: 6 }), flow.auth),
    refusal('DOCUMENT_UNIT_CHANGED'),
  );
  await flow.purchases.updatePurchase(purchaseId, editPayload({ unitName: 'كرتونة', unitMultiplier: 24 }), flow.auth);
  assert.equal((await flow.measure(edited)).globalQty, 72, 'a changed line reads the units of today');

  // Purchase orders.
  const approvals = { checkAndInitiateApproval: async () => ({ requiresApproval: false }) };
  const orders = new PurchaseOrdersService(flow.db, flow.purchases, approvals as never);
  const ordered = await flow.createProduct('ordered');
  const orderPayload = (line: Record<string, unknown>) =>
    ({
      supplierId: flow.supplierId,
      supplierName: 'supplier',
      warehouseId: flow.storeId,
      subtotal: 240,
      totalAmount: 240,
      items: [{ productId: ordered, productName: 'ordered', quantity: 2, unitCost: 120, total: 240, ...line }],
    }) as never;
  await assert.rejects(
    orders.createOrder(orderPayload({ unitName: 'كرتونة', unitMultiplier: 1 }), flow.auth),
    refusal('DOCUMENT_UNIT_CHANGED'),
  );
  assert.equal(await count('purchase_orders'), 0);
  const created = (await orders.createOrder(orderPayload({ unitName: 'كرتونة' }), flow.auth)) as { id: number };
  assert.equal((await lastLine('purchase_order_items')).multiplier, 12);

  await setCarton(ordered, 24);
  await orders.updateOrder(created.id, orderPayload({ unitName: 'كرتونة', unitMultiplier: 12 }), flow.auth);
  assert.equal((await lastLine('purchase_order_items')).multiplier, 12, 'a carried order line keeps its unit');
  await assert.rejects(
    orders.updateOrder(created.id, orderPayload({ unitName: 'كرتونة', unitMultiplier: 6 }), flow.auth),
    refusal('DOCUMENT_UNIT_CHANGED'),
  );

  // A request body cannot declare lines as carried.
  const spoofed = { unitName: 'كرتونة', unitMultiplier: 12 };
  await assert.rejects(
    flow.purchases.createPurchase(
      payload(flow, [{ productId: ordered, qty: 1, cost: 120, ...spoofed }], {
        keptUnits: [spoofed],
        internal: { keptUnits: [spoofed] },
      }),
      flow.auth,
    ),
    refusal('DOCUMENT_UNIT_CHANGED'),
  );

  await orders.confirmOrder(created.id, flow.auth);
  const converted = (await orders.convertToBill(created.id, flow.auth)) as { convertedPurchaseId: number };
  assert.ok(converted.convertedPurchaseId > 0);
  assert.deepEqual(await lastLine('purchase_items'), { unitName: 'كرتونة', multiplier: 12 });

  // A request for quotation names its unit; the order it becomes counts it.
  const quoted = await flow.createProduct('quoted');
  const rfqs = new PurchaseRfqsService(flow.db);
  const rfq = await rfqs.createRfq(flow.auth, {
    title: 'spec',
    items: [{ product_id: quoted, product_name: 'quoted', unit_name: 'كرتونة', target_quantity: 2 }],
  } as never);
  const rfqItem = await flow.db
    .selectFrom('purchase_rfq_items' as never)
    .select('id' as never)
    .where('tenant_id' as never, '=', flow.tenantId as never)
    .executeTakeFirstOrThrow();
  await rfqs.submitSupplierBid(flow.auth, Number(rfq.id), {
    supplier_id: flow.supplierId,
    supplier_name: 'supplier',
    item_bids: [{ rfq_item_id: Number((rfqItem as { id: number }).id), quoted_unit_cost: 120 }],
  } as never);
  await rfqs.selectWinnerAndConvertToPo(flow.auth, Number(rfq.id), flow.supplierId);
  assert.deepEqual(await lastLine('purchase_order_items'), { unitName: 'كرتونة', multiplier: 12 });

  await flow.db.destroy();
  console.log('PASS purchase-unit-authority');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
