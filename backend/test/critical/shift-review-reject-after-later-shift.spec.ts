/*
 * INV-SHIFT-WINDOW-LATEST-OPENED: rejecting a close review reopens the
 * shift (closed_at = null). It must not swallow the sales, expenses,
 * services, collections, supplier payments or returns of a LATER,
 * already closed shift of the same cashier, and closing it again over
 * that later window must change nothing.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { authFor, buildDrawerFixture, PASSWORD } from '../helpers/drawer-contract-fixture';

async function main(): Promise<void> {
  const f = await buildDrawerFixture();
  const admin = authFor(f.adminId, 'admin');
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const scoped = { ...f.scope, branch_id: f.branchId, location_id: f.locationId, created_by: f.cashierId };
  const activity = async (saleAmount: number, unit: number, when: Date) => {
    await f.cashSale(f.cashierId, saleAmount, when);
    await f.insert('expenses', { ...scoped, title: 'e', amount: unit, expense_date: when, created_at: when });
    await f.insert('services', {
      ...scoped,
      name: 's',
      amount: unit * 3,
      payment_channel: 'cash',
      service_date: when,
      created_at: when,
    });
    const customerId = await f.insert('customers', { ...f.scope, name: `c${unit}` });
    await f.insert('customer_payments', {
      ...scoped,
      customer_id: customerId,
      amount: unit * 5,
      payment_channel: 'cash',
      note: '',
      created_at: when,
    });
    await f.insert('supplier_payments', {
      ...scoped,
      supplier_id: f.supplierId,
      amount: unit * 2,
      payment_channel: 'cash',
      note: '',
      payment_date: when,
      created_at: when,
    });
  };

  const first = await f.openShift(f.cashierId, 1000, at(180));
  await activity(100, 1, at(150));
  const expectedOf = (id: number) => f.drawer.computeShiftExpectedCash(id, admin);
  // 1000 + 100 sale - 1 expense + 3 service + 5 collection - 2 supplier
  const firstExpected = 1105;
  assert.equal(await expectedOf(first), firstExpected);
  await f.db
    .updateTable('cashier_shifts')
    .set({ status: 'pending_review', closed_at: at(120), counted_cash: firstExpected, variance: 0 })
    .where('id', '=', first)
    .execute();

  const second = await f.openShift(f.cashierId, 200, at(60));
  await activity(400, 10, at(45));
  const secondExpected = 200 + 400 - 10 + 30 + 50 - 20;
  assert.equal(await expectedOf(second), secondExpected);
  await f.db
    .updateTable('cashier_shifts')
    .set({
      status: 'closed',
      closed_at: at(30),
      expected_cash: secondExpected,
      counted_cash: secondExpected,
      variance: 0,
    })
    .where('id', '=', second)
    .execute();

  await f.drawer.reviewCashierShiftClose(first, { decision: 'reject', note: 'recount please' }, admin);
  assert.equal(await expectedOf(first), firstExpected, 'the reopened shift excludes the later shift window');
  assert.equal(await expectedOf(second), secondExpected, 'the later shift is unchanged');

  const listed = (await f.drawer.listCashierShifts({}, admin)).cashierShifts as Array<any>;
  const row = listed.find((s) => Number(s.id) === first);
  assert.equal(row.cashSalesTotal, 100);
  assert.equal(row.expensesTotal, 1);
  assert.equal(row.serviceCashTotal, 3);
  assert.equal(row.customerCollectionsTotal, 5);
  assert.equal(row.supplierPaymentsTotal, 2);
  const amounts = row.movementItems.map((item: any) => item.amount);
  for (const later of [400, 10, 50, 20]) assert.ok(!amounts.includes(later), `movement list leaked ${later}`);

  // Close the first shift again: its window now spans the second one.
  await f.drawer.closeCashierShift(
    first,
    { countedCash: firstExpected, managerPin: PASSWORD, note: 'recounted' },
    admin,
  );
  assert.equal(await expectedOf(first), firstExpected, 'still right after closing again');
  assert.equal(await expectedOf(second), secondExpected);
  await f.drawer.reviewCashierShiftClose(first, { decision: 'approve', note: 'ok after recount' }, admin);
  const stored = await f.db
    .selectFrom('cashier_shifts')
    .select(['id', 'expected_cash', 'status'])
    .orderBy('id')
    .execute();
  assert.deepEqual(
    stored.map((s: any) => [Number(s.id), Number(s.expected_cash), s.status]),
    [
      [first, firstExpected, 'closed'],
      [second, secondExpected, 'closed'],
    ],
  );
  assert.deepEqual(await f.driftingShifts(), [], 'the integrity report restates the same windows');

  console.log('shift-review-reject-after-later-shift: all cases passed');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
