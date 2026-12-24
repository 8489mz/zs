/*
 * INV-SHIFT-SALE-CASH-ATTRIBUTION: with requireCashierShiftForSales off,
 * a sale by a user with no shift is counted by the one shift covering
 * its moment. That must not depend on the shift's status: the figure
 * computed at close equals the one recomputed at approval.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { authFor, buildDrawerFixture, PASSWORD } from '../helpers/drawer-contract-fixture';

async function main(): Promise<void> {
  const f = await buildDrawerFixture();
  const admin = authFor(f.adminId, 'admin');
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);

  const shiftId = await f.openShift(f.cashierId, 300, at(120));
  await f.cashSale(f.cashierId, 100, at(90));
  await f.cashSale(f.adminId, 45, at(80)); // no shift of its own
  const expected = 445;
  assert.equal(await f.drawer.computeShiftExpectedCash(shiftId, admin), expected);

  const stored = async () => {
    const row = await f.db
      .selectFrom('cashier_shifts')
      .select(['status', 'expected_cash', 'variance'])
      .where('id', '=', shiftId)
      .executeTakeFirstOrThrow();
    return [row.status, Number(row.expected_cash), Number(row.variance)];
  };
  await f.drawer.closeCashierShift(shiftId, { countedCash: expected, managerPin: PASSWORD, note: 'close' }, admin);
  assert.deepEqual(await stored(), ['pending_review', expected, 0]);
  assert.equal(await f.drawer.computeShiftExpectedCash(shiftId, admin), expected, 'same figure once not open');

  await f.drawer.reviewCashierShiftClose(shiftId, { decision: 'approve', note: 'approved' }, admin);
  assert.deepEqual(await stored(), ['closed', expected, 0]);
  assert.deepEqual(await f.driftingShifts(), []);

  // Two shifts covering the same moment: the sale belongs to neither.
  const other = await f.openShift(f.adminId, 0, at(20));
  const twin = await f.openShift(f.cashierId, 0, at(19));
  const outsider = await f.insert('users', {
    ...f.scope,
    username: 'no-shift',
    role: 'admin',
    password_hash: 'x',
    password_salt: '',
  });
  await f.cashSale(outsider, 7, at(10));
  assert.equal(await f.drawer.computeShiftExpectedCash(other, admin), 0);
  assert.equal(await f.drawer.computeShiftExpectedCash(twin, admin), 0);

  console.log('shift-close-approve-expected-parity: all cases passed');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
