/**
 * INV-NEGATIVE-STOCK-PATHS: with negative sales switched off, sale, sale
 * edit, transfer, purchase return, purchase cancel, count, adjustment,
 * food waste and manufacturing leave no location and no product below
 * zero. PINNED_BELOW_ZERO lists the paths that currently do; the list is
 * exact.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { sql } from 'kysely';
import { AuditService } from '../../src/core/audit/audit.service';
import { MarketplaceSyncSimulationService } from '../../src/modules/storefront/services/marketplace-sync-simulation.service';
import { bootInventoryFlow, purchasePayload, salePayload, type InventoryFlow } from '../helpers/inventory-flow-harness';

/** path -> the global stock it leaves behind (current behaviour). */
const PINNED_BELOW_ZERO: Record<string, number> = {
  'simulated marketplace order': -1,
};

async function main(): Promise<void> {
  const flow: InventoryFlow = await bootInventoryFlow('EGP', 'floor');
  const below: Record<string, number> = {};
  const outcomes: string[] = [];

  /** A fresh product with `qty` pieces in the store location. */
  const stocked = async (name: string, qty: number): Promise<number> => {
    const id = await flow.createProduct(name);
    if (qty > 0) await flow.purchases.createPurchase(purchasePayload(flow, id, qty, 10 + id / 100), flow.auth);
    return id;
  };

  const lowest = async (productId: number) => {
    const m = await flow.measure(productId);
    const rows = await sql<{ v: string | null }>`SELECT MIN(qty) AS v FROM product_location_stock
      WHERE tenant_id = ${flow.tenantId} AND product_id = ${productId}`.execute(flow.db);
    return { global: m.globalQty, location: Number(rows.rows[0]?.v ?? 0) };
  };

  const check = async (path: string, productId: number, action: () => Promise<unknown>): Promise<void> => {
    let outcome = 'accepted';
    try {
      await action();
    } catch (error) {
      const e = error as { code?: string; response?: { code?: string }; message: string };
      outcome = `refused ${e.code ?? e.response?.code ?? e.message}`;
    }
    const { global, location } = await lowest(productId);
    if (global < 0 || location < 0) below[path] = global;
    outcomes.push(`${path}: ${outcome}; stock ${global}`);
  };

  const sold = await stocked('sale', 2);
  await check('sale', sold, () => flow.sales.createSale(salePayload(flow, sold, 5), flow.auth));
  await check('sale of a larger unit', sold, () => flow.sales.createSale(salePayload(flow, sold, 1, true), flow.auth));

  const edited = await stocked('edit', 5);
  await flow.sales.createSale(salePayload(flow, edited, 2), flow.auth);
  const editedSale = await flow.latestId('sales');
  await check('sale edit', edited, () =>
    flow.sales.updateSale(
      editedSale,
      { ...(salePayload(flow, edited, 9) as object), editReason: 'spec' } as never,
      flow.auth,
    ),
  );

  const moved = await stocked('transfer', 2);
  await check('transfer', moved, () =>
    flow.transfers.createStockTransfer(
      { fromLocationId: flow.storeId, toLocationId: flow.backId, items: [{ productId: moved, qty: 5 }] } as never,
      flow.auth,
    ),
  );

  const returned = await stocked('purchase return', 10);
  const returnedPurchase = await flow.latestId('purchases');
  await flow.sales.createSale(salePayload(flow, returned, 8), flow.auth);
  await check('purchase return', returned, () =>
    flow.returns.createReturn(
      { type: 'purchase', invoiceId: returnedPurchase, items: [{ productId: returned, qty: 5 }] } as never,
      flow.auth,
    ),
  );
  await check('purchase cancel', returned, () => flow.purchases.cancelPurchase(returnedPurchase, 'spec', flow.auth));

  // A count applies counted - current, and a counted quantity is never negative.
  const counted = await stocked('count', 4);
  await check('count with a negative quantity', counted, () =>
    flow.counts.createStockCountSession(
      { locationId: flow.storeId, branchId: flow.branchId, items: [{ productId: counted, countedQty: -1 }] } as never,
      flow.auth,
    ),
  );
  await flow.counts.createStockCountSession(
    { locationId: flow.storeId, branchId: flow.branchId, items: [{ productId: counted, countedQty: 0 }] } as never,
    flow.auth,
  );
  const session = Number(
    (
      await sql<{ v: number }>`SELECT MAX(id) AS v FROM stock_count_sessions
      WHERE tenant_id = ${flow.tenantId}`.execute(flow.db)
    ).rows[0].v,
  );
  await flow.sales.createSale(salePayload(flow, counted, 4), flow.auth);
  await check('count posted after the stock moved', counted, () =>
    flow.counts.postStockCountSession(session, flow.auth),
  );

  const adjusted = await stocked('adjustment', 2);
  await check('adjustment', adjusted, () =>
    flow.adjustments.createInventoryAdjustment(
      {
        productId: adjusted,
        actionType: 'deduct',
        qty: 5,
        reason: 'spec',
        locationId: flow.storeId,
        branchId: flow.branchId,
      } as never,
      flow.auth,
    ),
  );

  const wasted = await stocked('food waste', 2);
  await check('food waste', wasted, () =>
    flow.foodWaste.logWaste(flow.auth, {
      branchId: flow.branchId,
      productId: wasted,
      quantity: 5,
      reason: 'spoiled',
    } as never),
  );

  const component = await stocked('component', 2);
  const finished = await flow.createProduct('finished');
  const bom = (await flow.manufacturing.createBom(
    {
      productId: finished,
      quantity: 1,
      lines: [{ componentProductId: component, quantity: 5, unitName: 'قطعة', unitMultiplier: 1, expectedCost: 10 }],
    } as never,
    flow.auth,
  )) as { bomId: number };
  const order = (await flow.manufacturing.createWorkOrder(
    {
      bomId: bom.bomId,
      quantityToProduce: 1,
      sourceLocationId: flow.storeId,
      destinationLocationId: flow.storeId,
    } as never,
    flow.auth,
  )) as { workOrderId: number };
  await check('manufacturing', component, () =>
    flow.manufacturing.completeWorkOrder(order.workOrderId, {} as never, flow.auth),
  );

  const listed = await stocked('marketplace', 0);
  await sql`INSERT INTO tenants
      (id, slug, business_name, owner_name, owner_phone, activity_type, status, trial_starts_at, trial_ends_at)
    VALUES (${flow.tenantId}, ${flow.tenantId}, 'spec', 'spec', '0', 'retail', 'active', NOW(), NOW())
    ON CONFLICT (id) DO NOTHING`.execute(flow.db);
  const simulation = new MarketplaceSyncSimulationService({
    db: flow.db,
    getSettingJson: (async () => [{ productId: listed, marketplace: 'amazon', marketplaceSku: 'SKU' }]) as never,
    setSettingJson: async () => undefined,
    syncInventory: async () => ({ syncedCount: 0, updatedMappings: [] }),
    audit: new AuditService(flow.db),
    planFeatureService: { hasFeature: () => true } as never,
  });
  await check('simulated marketplace order', listed, () => simulation.simulateIncomingOrder('amazon', flow.auth));

  assert.deepEqual(below, PINNED_BELOW_ZERO, `paths below zero changed\n${outcomes.join('\n')}`);
  console.log(`negative-stock-paths: ${outcomes.length} paths — PASS\n  ${outcomes.join('\n  ')}`);
  await flow.db.destroy();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
