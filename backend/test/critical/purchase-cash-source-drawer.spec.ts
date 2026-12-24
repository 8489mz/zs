/*
 * INV-DRAWER-DOCUMENT-CASH-LINK for cash purchases, on the full
 * migrated schema with the real purchase and drawer services:
 * a drawer purchase lowers expected cash and links the shift, main
 * treasury leaves it alone and credits 1111, cancel restores it, an
 * edit nets on the same drawer.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { sql } from 'kysely';
import { authFor, buildDrawerFixture, TENANT } from '../helpers/drawer-contract-fixture';

async function rejectsWith(work: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(work, (error: { code?: string }) => {
    assert.equal(error.code, code);
    return true;
  });
}

async function main(): Promise<void> {
  const f = await buildDrawerFixture();
  const admin = authFor(f.adminId, 'admin');
  const cashier = authFor(f.cashierId, 'cashier');
  let invoice = 0;
  const payload = (cost: number, extra: Record<string, unknown> = {}) =>
    ({
      supplierId: f.supplierId,
      supplierInvoiceNo: `INV-${++invoice}`,
      confirmedDuplicateWarning: true,
      paymentType: 'cash',
      branchId: f.branchId,
      locationId: f.locationId,
      items: [{ productId: f.productId, qty: 1, cost }],
      ...extra,
    }) as any;
  const create = async (cost: number, auth = cashier, extra: Record<string, unknown> = {}) =>
    Number((await f.purchases.createPurchase(payload(cost, extra), auth)).purchaseId);
  const treasury = async (purchaseId: number) =>
    (
      await sql<{ txn_type: string; amount: string; shift: string | null; code: string }>`
        select tt.txn_type, tt.amount, tt.cashier_shift_id as shift, a.code
        from treasury_transactions tt join accounting_accounts a on a.id = tt.chart_account_id
        where tt.tenant_id = ${TENANT} and tt.reference_type = 'purchase' and tt.reference_id = ${purchaseId}
        order by tt.id`.execute(f.db)
    ).rows.map((r) => [r.txn_type, Number(r.amount), r.shift == null ? null : Number(r.shift), r.code]);
  const credits = async (purchaseId: number) =>
    (
      await sql<{ code: string }>`
        select a.code from journal_entries j
        join journal_entry_lines l on l.journal_entry_id = j.id
        join accounting_accounts a on a.id = l.account_id
        where j.tenant_id = ${TENANT} and j.source_type = 'purchase' and j.source_id = ${purchaseId} and l.credit > 0
        `.execute(f.db)
    ).rows.map((r) => r.code);
  const cashSource = async (purchaseId: number) =>
    (await sql<{ v: string | null }>`select cash_source as v from purchases where id = ${purchaseId}`.execute(f.db))
      .rows[0].v;

  // A cashier without an open shift cannot pay a purchase in cash.
  await rejectsWith(create(10), 'OPEN_SHIFT_REQUIRED');
  // A manager without a shift posts as before: 1110, unlinked.
  const unlinked = await create(15, admin);
  assert.deepEqual(await treasury(unlinked), [['purchase', -15, null, '1110']]);
  assert.equal(await cashSource(unlinked), null);

  const shiftId = await f.openShift(f.cashierId, 500, new Date(Date.now() - 3_600_000));
  const expected = () => f.drawer.computeShiftExpectedCash(shiftId, admin);
  assert.equal(await expected(), 500);

  const drawerPurchase = await create(100);
  assert.equal(await expected(), 400, 'drawer purchase lowers expected cash');
  assert.deepEqual(await treasury(drawerPurchase), [['purchase', -100, shiftId, '1110']]);
  assert.equal(await cashSource(drawerPurchase), 'cash_drawer');
  assert.deepEqual(await credits(drawerPurchase), ['1110']);

  await rejectsWith(create(20, cashier, { cashSource: 'main_treasury' }), 'MAIN_TREASURY_PAYOUT_FORBIDDEN');
  const safePurchase = await create(70, admin, { cashSource: 'main_treasury' });
  assert.equal(await expected(), 400, 'main treasury never touches the drawer');
  assert.deepEqual(await treasury(safePurchase), [['purchase', -70, null, '1111']]);
  assert.deepEqual(await credits(safePurchase), ['1111']);
  await f.purchases.cancelPurchase(safePurchase, 'test', admin);
  assert.deepEqual((await treasury(safePurchase))[1], ['purchase_cancel', 70, null, '1111']);
  assert.equal(await expected(), 400);

  await rejectsWith(create(401), 'CASH_DRAWER_INSUFFICIENT_BALANCE');

  const items = await f.drawer.listCashierShifts({}, admin);
  const row = (items.cashierShifts as Array<any>).find((s) => Number(s.id) === shiftId);
  const movement = row.movementItems.find((m: any) => m.kind === 'cash_out');
  assert.equal(movement.amount, 100, 'the shift lists the purchase payment');
  assert.equal(movement.reversible, undefined);

  // Edit: restore then apply on the same drawer, checked after the restore.
  // Posted invoices are not editable, so the header is put in an editable state.
  const edited = await create(300);
  assert.equal(await expected(), 100);
  const makeEditable = () => sql`update purchases set status = 'received' where id = ${edited}`.execute(f.db);
  const edit = async (cost: number, auth = admin) => {
    await makeEditable();
    await f.purchases.updatePurchase(edited, payload(cost, { editReason: 'fix price' }), auth);
  };
  await edit(350);
  assert.equal(await expected(), 50, 'an edit does not fail on its own old amount');
  await edit(200);
  assert.equal(await expected(), 200, 'a twice-edited purchase still nets on the latest row');
  await rejectsWith(edit(401), 'CASH_DRAWER_INSUFFICIENT_BALANCE');
  assert.equal(await expected(), 200);
  assert.equal(await cashSource(edited), 'cash_drawer');

  await f.purchases.cancelPurchase(drawerPurchase, 'test', admin);
  assert.equal(await expected(), 300, 'cancel returns the cash to the original shift');
  assert.deepEqual((await treasury(drawerPurchase))[1], ['purchase_cancel', 100, shiftId, '1110']);

  // A legacy unlinked purchase restores unlinked.
  await f.purchases.cancelPurchase(unlinked, 'test', admin);
  assert.deepEqual((await treasury(unlinked))[1], ['purchase_cancel', 15, null, '1110']);
  assert.equal(await expected(), 300);

  // A purchase order moves no cash and demands no shift; the receipt pays.
  await f.db.updateTable('cashier_shifts').set({ status: 'closed', closed_at: new Date() }).execute();
  const order = await create(40, cashier, { lifecycleStatus: 'purchase_order' });
  assert.deepEqual(await treasury(order), []);
  const second = await f.openShift(f.cashierId, 90, new Date());
  const item = (await sql<{ id: number }>`select id from purchase_items where purchase_id = ${order}`.execute(f.db))
    .rows[0];
  await f.purchases.receivePurchaseGoods(order, [{ itemId: Number(item.id), receivedQty: 1 }], cashier);
  assert.deepEqual(await treasury(order), [['purchase', -40, second, '1110']]);
  assert.equal(await f.drawer.computeShiftExpectedCash(second, admin), 50);

  console.log('purchase-cash-source-drawer: all cases passed');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
