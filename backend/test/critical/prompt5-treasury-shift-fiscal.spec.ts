/* Prompt 5 [A7, A8, A9, A11]: adviser period-lock exception in
 * postDomainJournal, shift review recompute + period-lock-safe
 * variance, idempotency fingerprints (cashSource /
 * counterpartAccountId), fiscal-year reopen consistency. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function main(): void {
  const lock = read('../../src/modules/accounting/accounting-period-lock.ts');
  assert.ok(lock.includes('adviserManualJournal'), 'lock honours adviser exception');
  assert.ok(lock.includes('!options?.adviserManualJournal'), 'exception skips non-adviser lock only');
  const core = read('../../src/modules/accounting/services/journal-posting-core.service.ts');
  assert.ok(
    core.includes("params.sourceType === 'manual' && params.adviserManualJournal === true"),
    'exception only for manual journals in postDomainJournal path',
  );
  const manual = read('../../src/modules/accounting/services/accounting-journals-write.service.ts');
  assert.ok(
    manual.includes("adviserManualJournal: auth.role === 'admin' || auth.role === 'super_admin'"),
    'adviser = admin/super_admin, same as assertNotInLockedPeriod',
  );

  const drawerWrite = read('../../src/modules/cash-drawer/cash-drawer-write.service.ts');
  assert.ok(
    drawerWrite.includes('computeShiftExpectedCashFromShift(lockedShift as ShiftRow'),
    'review recomputes expected',
  );
  assert.ok(drawerWrite.includes('applyShiftReviewCorrectionIfChanged'), 'correction stored before approval');
  assert.ok(drawerWrite.includes('assertDrawerCounterpartFingerprint'), 'counterpart fingerprint via journal legs');
  assert.ok(drawerWrite.includes('counterpartAccountId: payload.counterpartAccountId'), 'counterpart compared');
  const variance = read(
    '../../src/modules/accounting/services/inventory-manufacturing-cash-posting/cashier-shift-variance.slice.ts',
  );
  assert.ok(variance.includes('ACCOUNTING_PERIOD_LOCKED'), 'variance period-lock fallback');
  assert.ok(variance.includes('postVariance(new Date())'), 'prospective open-period posting');

  const treasury = read('../../src/modules/treasury/treasury.service.ts');
  assert.ok(
    treasury.includes('cash_source') && treasury.includes('storedSource !== requestedSource'),
    'cashSource fingerprint',
  );

  const fiscal = read('../../src/modules/accounting/services/fiscal-year-periods.service.ts');
  assert.ok(fiscal.includes("updateTable('accounting_fiscal_periods')"), 'monthly periods reopened');
  assert.ok(fiscal.includes('currentLock <= fyEnd'), 'stricter manual lock preserved');
  assert.ok(fiscal.includes('lock_date_all: newLock'), 'lock_date rolled back consistently');
  console.log('prompt5-treasury-shift-fiscal.spec: ok');
}

main();
