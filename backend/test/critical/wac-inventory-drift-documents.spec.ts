/**
 * INV-WAC-INVENTORY-NO-DRIFT, document paths: edits, cancellations,
 * receipts, landed cost, returns, transfers, counts, waste and
 * manufacturing. After every step: global stock = sum of location
 * balances = sum of movements; the change of quantity x WAC matches
 * the change of the GL inventory account within one minor unit (or the
 * pinned amount); every journal balances. 2- and 3-decimal currencies.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { sql } from 'kysely';
import {
  bootInventoryFlow,
  insertRow,
  purchasePayload,
  salePayload,
  type InventoryFlow,
} from '../helpers/inventory-flow-harness';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { PurchaseOrdersService } from '../../src/modules/purchases/services/purchase-orders.service';
import { GoodsReceiptService } from '../../src/modules/purchases/services/goods-receipt.service';
import { PurchaseLandedCostsService } from '../../src/modules/purchases/services/purchase-landed-costs.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { AuditService } from '../../src/core/audit/audit.service';

/**
 * Step -> change of (quantity x WAC - GL) it leaves, beyond one minor unit.
 * The purchase edit route moves stock and cost and writes no journal.
 */
const EDIT = {
  'purchase edit of the quantity': 32,
  'purchase edit of the price': 14,
  'purchase edit of the unit': 90,
};
const PINNED: Record<string, Record<string, number>> = { EGP: EDIT, KWD: EDIT };

async function run(currency: 'EGP' | 'KWD'): Promise<void> {
  const flow: InventoryFlow = await bootInventoryFlow(currency, `docs-${currency.toLowerCase()}`);
  const minorUnit = currency === 'KWD' ? 0.001 : 0.01;
  const products: number[] = [];
  const pinned: Record<string, number> = {};
  const seen: string[] = [];
  let lastGap = 0;

  const q = async <T>(query: ReturnType<typeof sql<T>>): Promise<T> => (await query.execute(flow.db)).rows[0] as T;
  const product = async (name: string): Promise<number> => {
    const id = await flow.createProduct(`${currency} ${name}`);
    products.push(id);
    return id;
  };
  const step = async (name: string, productId: number, expectedQty: number): Promise<void> => {
    const measured = await Promise.all(products.map((id) => flow.measure(id)));
    const own = measured[products.indexOf(productId)];
    assert.equal(own.globalQty, expectedQty, `${currency} ${name}: global quantity\n${seen.join('\n')}`);
    assert.equal(Number(own.locationSum.toFixed(3)), expectedQty, `${currency} ${name}: location balances`);
    assert.equal(Number(own.movementSum.toFixed(3)), expectedQty, `${currency} ${name}: movements`);
    const value = measured.reduce((sum, m) => sum + m.globalQty * m.wac, 0);
    const gap = Number((value - own.inventoryBalance).toFixed(6));
    const moved = Number((gap - lastGap).toFixed(6));
    lastGap = gap;
    seen.push(`${name}: qty ${own.globalQty} wac ${own.wac} gl ${own.inventoryBalance} step gap ${moved}`);
    if (Math.abs(moved) > minorUnit + 1e-9) pinned[name] = moved;
    await flow.assertJournalsBalance(`${currency} ${name}`);
  };

  const posting = new AccountingPostingService(new AccountingTenantFoundationService());
  const audit = new AuditService(flow.db);
  const approvals = { checkAndInitiateApproval: async () => ({ requiresApproval: false }) };
  const orders = new PurchaseOrdersService(flow.db, flow.purchases, approvals as never);
  const receipts = new GoodsReceiptService(flow.db, posting, new PurchasesFinanceService(), audit);
  const landed = new PurchaseLandedCostsService(flow.db, posting);
  const lastId = async (table: string): Promise<number> =>
    Number(
      (await q<{ v: string }>(sql`SELECT MAX(id) AS v FROM ${sql.table(table)} WHERE tenant_id = ${flow.tenantId}`)).v,
    );
  const buy = async (productId: number, qty: number, cost: number, cartons = false): Promise<number> => {
    await flow.purchases.createPurchase(purchasePayload(flow, productId, qty, cost, cartons), flow.auth);
    return flow.latestId('purchases');
  };
  const sell = async (productId: number, qty: number, cartons = false): Promise<number> => {
    await flow.sales.createSale(salePayload(flow, productId, qty, cartons), flow.auth);
    return flow.latestId('sales');
  };

  // Sale edit and cancel.
  await sql`INSERT INTO settings (tenant_id, account_id, key, value) VALUES (${flow.tenantId}, ${flow.accountId}, 'managerPin', '"1234"')`.execute(
    flow.db,
  );
  const sold = await product('sold');
  await buy(sold, 50, 10.33);
  await step('purchase', sold, 50);
  const customerId = await insertRow(flow.db, 'customers', {
    tenant_id: flow.tenantId,
    account_id: flow.accountId,
    name: 'customer',
    credit_limit: 100000,
  });
  // A credit sale, so the edit and the cancel change the debt and no cash leg.
  const onCredit = (qty: number) => ({
    ...(salePayload(flow, sold, qty) as object),
    paymentType: 'credit',
    paymentChannel: 'credit',
    payments: [],
    customerId,
  });
  await flow.sales.createSale(onCredit(10) as never, flow.auth);
  const saleId = await flow.latestId('sales');
  await buy(sold, 20, 12.5);
  await step('price change after a sale', sold, 60);
  await flow.sales.updateSale(saleId, { ...onCredit(4), editReason: 'spec', managerPin: '1234' } as never, flow.auth);
  await step('sale edit', sold, 66);
  await flow.sales.cancelSale(saleId, 'spec', '1234', flow.auth);
  await step('sale cancel', sold, 70);

  // Purchase edit: posted documents are immutable, the route serves other statuses.
  const edited = await product('edited');
  const editedPurchase = await buy(edited, 10, 8);
  await sql`UPDATE purchases SET status = 'received' WHERE tenant_id = ${flow.tenantId} AND id = ${editedPurchase}`.execute(
    flow.db,
  );
  await step('purchase to edit', edited, 10);
  const edit = async (name: string, qty: number, cost: number, cartons: boolean, expected: number) => {
    const base = purchasePayload(flow, edited, qty, cost, cartons) as { items: object[] };
    await flow.purchases.updatePurchase(
      editedPurchase,
      { ...base, editReason: 'spec', items: [{ ...base.items[0], locationId: flow.storeId }] } as never,
      flow.auth,
    );
    await step(name, edited, expected);
  };
  await edit('purchase edit of the quantity', 14, 8, false, 14);
  await edit('purchase edit of the price', 14, 9, false, 14);
  await edit('purchase edit of the unit', 2, 108, true, 24);

  // Goods receipt and its bill.
  const received = await product('received');
  await buy(received, 5, 7);
  await step('opening stock', received, 5);
  const created = (await orders.createOrder(
    {
      supplierId: flow.supplierId,
      supplierName: 'supplier',
      warehouseId: flow.storeId,
      subtotal: 271.08,
      totalAmount: 271.08,
      items: [{ productId: received, productName: 'r', unitName: 'قطعة', quantity: 36, unitCost: 7.53, total: 271.08 }],
    } as never,
    flow.auth,
  )) as { id: number };
  await orders.confirmOrder(created.id, flow.auth);
  const orderLine = await lastId('purchase_order_items');
  await receipts.createGoodsReceipt(
    {
      purchaseOrderId: created.id,
      supplierId: flow.supplierId,
      locationId: flow.storeId,
      // prettier-ignore
      lines: [{ purchaseOrderItemId: orderLine, productId: received, orderedQty: 36, receivedQty: 36,
        acceptedQty: 36, rejectedQty: 0, unitCost: 7.53 }],
    } as never,
    flow.auth,
  );
  await receipts.postGoodsReceipt(await lastId('goods_receipt_notes'), flow.auth);
  await step('goods receipt', received, 41);
  await receipts.createBillFromReceipts(
    {
      purchaseOrderId: created.id,
      supplierId: flow.supplierId,
      supplierInvoiceNo: 'GRN-1',
      lines: [{ grnLineId: await lastId('goods_receipt_lines'), qty: 36, unitCost: 7.53 }],
    } as never,
    flow.auth,
  );
  await step('receipt bill', received, 41);

  // Landed cost after part of the stock is sold.
  const landedProduct = await product('landed');
  const landedPurchase = await buy(landedProduct, 30, 10);
  await sell(landedProduct, 18);
  await step('sold before the landed cost', landedProduct, 12);
  await landed.applyPurchaseLandedCosts(
    landedPurchase,
    { allocationMethod: 'value', costs: [{ costType: 'freight', description: 'spec', amount: 47 }] },
    flow.auth,
  );
  await step('landed cost after a partial sale', landedProduct, 12);

  // Purchase returns.
  const returned = await product('returned');
  const firstBuy = await buy(returned, 40, 5);
  await sell(returned, 15);
  await buy(returned, 25, 8.2);
  await step('sale and price change', returned, 50);
  const giveBack = (invoiceId: number, qty: number) =>
    flow.returns.createReturn(
      { type: 'purchase', invoiceId, items: [{ productId: returned, qty }] } as never,
      flow.auth,
    );
  await giveBack(firstBuy, 10);
  await step('purchase return after a sale and a price change', returned, 40);
  const cartonBuy = await buy(returned, 5, 100.01, true);
  await sell(returned, 7);
  await step('carton purchase', returned, 93);
  await giveBack(cartonBuy, 1);
  await step('first carton back', returned, 81);
  await giveBack(cartonBuy, 2);
  await step('two more cartons back', returned, 57);

  // Transfers.
  const moved = await product('moved');
  await buy(moved, 36, 3.37);
  const send = async (qty: number): Promise<number> => {
    await flow.transfers.createStockTransfer(
      { fromLocationId: flow.storeId, toLocationId: flow.backId, items: [{ productId: moved, qty }] } as never,
      flow.auth,
    );
    return flow.latestId('stock_transfers');
  };
  await flow.transfers.cancelStockTransfer(await send(12), flow.auth);
  await step('transfer cancelled before receipt', moved, 36);
  const shortId = await send(12);
  const shortLine = await lastId('stock_transfer_items');
  await flow.transfers.receiveStockTransfer(shortId, flow.auth, {
    items: [{ itemId: shortLine, receivedQty: 9 }],
    varianceReason: 'spec: lost in transit',
  });
  await step('transfer received short', moved, 33);

  // Stock counts.
  const counted = await product('counted');
  await buy(counted, 20, 6.66);
  // A count variance is approved by a manager's own password.
  const password = await createPasswordRecord('spec-approver-1');
  await sql`UPDATE users SET password_hash = ${password.hash}, password_salt = ${password.salt}
    WHERE tenant_id = ${flow.tenantId}`.execute(flow.db);
  const count = async (countedQty: number): Promise<void> => {
    await flow.counts.createStockCountSession(
      { locationId: flow.storeId, branchId: flow.branchId, items: [{ productId: counted, countedQty }] } as never,
      flow.auth,
    );
    await flow.counts.postStockCountSession(await lastId('stock_count_sessions'), flow.auth, 'spec-approver-1');
  };
  await count(23);
  await step('count with a surplus', counted, 23);
  await count(17);
  await step('count with a shortage', counted, 17);

  // Food waste.
  await flow.foodWaste.logWaste(flow.auth, {
    branchId: flow.branchId,
    productId: counted,
    quantity: 2,
    reason: 'spoilage',
  } as never);
  await step('food waste', counted, 15);

  // Manufacturing and unbuild.
  const material = await product('material');
  const made = await product('made');
  await buy(material, 100, 1.37);
  await step('material purchase', material, 100);
  const bom = await flow.manufacturing.createBom(
    {
      productId: made,
      quantity: 1,
      lines: [{ componentProductId: material, quantity: 3, unitName: 'قطعة', expectedCost: 1.37 }],
    } as never,
    flow.auth,
  );
  const order = (await flow.manufacturing.createWorkOrder(
    {
      bomId: bom.bomId,
      quantityToProduce: 7,
      sourceLocationId: flow.storeId,
      destinationLocationId: flow.storeId,
    } as never,
    flow.auth,
  )) as { workOrderId: number };
  await flow.manufacturing.completeWorkOrder(order.workOrderId, {} as never, flow.auth);
  await step('manufacturing completion', made, 7);
  await flow.manufacturing.createUnbuildOrder(
    { productId: made, bomId: bom.bomId, quantity: 2, warehouseId: flow.storeId } as never,
    flow.auth,
  );
  await step('unbuild', made, 5);

  console.log(`wac-inventory-drift-documents ${currency}\n  ${seen.join('\n  ')}`);
  assert.deepEqual(pinned, PINNED[currency], `${currency}: valuation gaps changed`);
  await flow.db.destroy();
}

async function main(): Promise<void> {
  await run('EGP');
  await run('KWD');
  console.log('PASS wac-inventory-drift-documents');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
