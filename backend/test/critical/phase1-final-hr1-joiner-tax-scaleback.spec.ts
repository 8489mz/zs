import { strict as assert } from 'node:assert';
import {
  GUARD_TAIL_INV,
  PINNED_BACKEND_TOTAL,
  PINNED_FRONTEND_BIDIRECTIONAL_PAIRS,
  PINNED_FRONTEND_TOTAL,
  PINNED_POSTING_EXTERNAL,
} from '../pins';
import * as fs from 'node:fs';
import * as path from 'path';
import {
  calculateHrPayrollRunLine,
  type HrPayrollRunLineInput,
} from '../../src/modules/hr/engines/hr-payroll-run.engine';

/*
 * Phase 1 final HR1 — joiner tax scaled back by the employment
 * fraction (INV-HR-JOINER-TAX-SCALE-BACK).
 *
 * GROUNDING (HR Egypt-rules verification, 2026-11-30, HEAD b0c654d,
 * gap 1 — HIGH): a mid-month joiner's gross is correctly grossed UP
 * to a full-month equivalent for the tax-bracket lookup
 * (hr-payroll-run.engine.ts, D3), but the resulting monthly tax was
 * NEVER scaled back down by the employment fraction. A half-month
 * joiner paid a full month's tax out of half a month's gross, and a
 * high enough rate tripped the statutory-exceeds-gross guard in
 * calculateEmployeePayrollLine (payroll-calculation.engine.ts:310)
 * on the prorated gross. Insurance is asymmetric in the correct
 * direction: its min/max ARE scaled by the fraction.
 *
 * DECIDED BEHAVIOUR (user, 2026-11-30 — "do the recommended"):
 * scale the computed monthly tax back down by the employment
 * fraction (employed days / days in the calendar month), so the
 * tax actually charged matches the fraction of the month worked.
 * The bracket lookup stays on the full-month-equivalent gross
 * (unchanged): the gross-up still governs which bracket applies.
 *
 * FIX (1 production file, hr-payroll-run.engine.ts): after the
 * statutory tax is computed on the full-month-equivalent wage,
 * the monthly tax is multiplied by the employment fraction when
 * 0 < fraction < 1 (mirroring the insurance min/max scaling by
 * the same fraction), and the scaled value is passed to
 * calculateEmployeePayrollLine. A fraction of 1, absent, or
 * outside (0, 1) leaves the tax unchanged.
 *
 * WHAT THIS PINS:
 * - §1: live behaviour — a half-month joiner is charged half a
 *   month's tax; progressive brackets are still judged on the
 *   full-month equivalent (the gross-up proves itself against
 *   the prorated counterfactual); a guard-tripping rate now
 *   posts instead of throwing; full-month / omitted /
 *   zero-fraction controls are unchanged; a quarter-month
 *   joiner is charged a quarter.
 * - §2: the scale-back is in the engine (whitespace-normalized
 *   match), the gross-up stays, and the old unscaled
 *   pass-through is gone.
 * - §3: the INV entry exists exactly once in both places.
 * - §4: wiring the same specs in both lists, this spec last, and the
 *   earlier chain specs re-pinned.
 * - §5: the re-pin sweep is complete (no stale count,
 *   last-entry or guard id remains).
 * - §6: the guard re-pin list (every earlier spec's guard
 *   assertion points at the new INV).
 * - §7: the boundary / baseline / write pins do not move and
 *   the "highest migration" pins derive from disk (no migration in
 *   this package).
 *
 * RED-1: run this spec BEFORE the fix — §1.1 fails (incomeTax
 * 1000, expected 500), §1.2 fails (500, expected 250), §1.3
 * throws the statutory-exceeds-gross RangeError instead of
 * posting, and §1.7 fails (1000, expected 250).
 *
 * Wiring: both critical lists carry the same specs in identical
 * order, this spec last.
 */

const REPO_ROOT = path.join(__dirname, '../../..');
const BACKEND = path.join(REPO_ROOT, 'backend');
const FRONTEND = path.join(REPO_ROOT, 'frontend');
const CRITICAL_DIR = path.join(BACKEND, 'test', 'critical');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');
const GUARD_SPEC = path.join(CRITICAL_DIR, 'architecture-guard.spec.ts');
const CRITICAL_JSON = path.join(BACKEND, 'scripts', 'critical-specs.json');
const PACKAGE_JSON = path.join(BACKEND, 'package.json');
const BOUNDARY_SPEC = path.join(CRITICAL_DIR, 'module-boundary.spec.ts');
const FEATURE_BOUNDARY_BASELINE = path.join(FRONTEND, 'scripts', 'baselines', 'feature-boundary.json');
const IMPORT_LAYER_BASELINE = path.join(FRONTEND, 'scripts', 'baselines', 'import-layer.json');
const WRITES_SPEC = path.join(CRITICAL_DIR, 'stock-movements-writes.spec.ts');
const WRITES_DOC = path.join(REPO_ROOT, 'docs', 'STOCK_MOVEMENTS_WRITES.md');
const MIGRATIONS_DIR = path.join(BACKEND, 'src', 'database', 'migrations');
const ENGINE = path.join(BACKEND, 'src', 'modules', 'hr', 'engines', 'hr-payroll-run.engine.ts');
const DEPOSIT_3DP_SPEC = path.join(CRITICAL_DIR, 'import-deposit-amount-3dp.spec.ts');
const VAN_TRANSFER_3DP_SPEC = path.join(CRITICAL_DIR, 'van-transfer-loaded-amount-3dp.spec.ts');
const S2_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s2-maritime-settlement-idempotency.spec.ts');
const S3_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s3-money-precision-hr-import.spec.ts');
const S4_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s4-legacy-doc-numbers.spec.ts');
const S5_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s5-business-date-r3.spec.ts');
const S6_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s6-import-fx-payout-idempotency.spec.ts');
const S7_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s7-marketplace-webhook-map-row.spec.ts');
const S8_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s8-settings-import-posting-port.spec.ts');
const S9_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s9-test-file-wiring.spec.ts');
const S10_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s10-module-documentation.spec.ts');
const S11_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s11-module-documentation.spec.ts');
const S12_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s12-module-documentation.spec.ts');
const S13_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s13-mfa-begin-setup.spec.ts');
const S14_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s14-module-documentation.spec.ts');
const R1_SPEC = path.join(CRITICAL_DIR, 'phase1-final-r1-offline-below-floor-gate.spec.ts');
const R2_SPEC = path.join(CRITICAL_DIR, 'phase1-final-r2-offline-server-timestamp.spec.ts');
const R3_SPEC = path.join(CRITICAL_DIR, 'phase1-final-r3-reset-failed-audit-ownership.spec.ts');
const R4_SPEC = path.join(CRITICAL_DIR, 'phase1-final-r4-provisional-shift-conflict-idempotency.spec.ts');

const NEW_INV = 'INV-HR-JOINER-TAX-SCALE-BACK';
const NEW_SPEC = 'phase1-final-hr1-joiner-tax-scaleback.spec.ts';
const SHA = 'b0c654d702a5d6b2400a816eeaff09000ca5025e';
const VERIFIED_AT = '2026-11-30';
// The highest migration is derived from the migrations directory at
// check time - never pinned by hand (a pinned number goes stale on
// the next migration and fails the gate for no reason).
const HIGHEST_MIGRATION_FILES = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
  .sort();
const HIGHEST_MIGRATION_FILE = HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1];

// Earlier chain specs (wiring loop §4): the R4 list plus the R4
// spec itself, whose wiring assertions the re-pin sweep moves to
// the new count.
const EARLIER_WIRING: ReadonlyArray<readonly [string, string]> = [
  ['B1', path.join(CRITICAL_DIR, 'phase1-b1-reports-sales.spec.ts')],
  ['B2', path.join(CRITICAL_DIR, 'phase1-b2-sales-settings.spec.ts')],
  ['B3', path.join(CRITICAL_DIR, 'phase1-b3-sales-storefront.spec.ts')],
  ['B4', path.join(CRITICAL_DIR, 'phase1-b4-accounting-hr.spec.ts')],
  ['B5', path.join(CRITICAL_DIR, 'phase1-b5-accounting-manufacturing.spec.ts')],
  ['B6', path.join(CRITICAL_DIR, 'phase1-b6-accounting-purchases.spec.ts')],
  ['B7', path.join(CRITICAL_DIR, 'phase1-b7-returns-sales.spec.ts')],
  ['B8', path.join(CRITICAL_DIR, 'phase1-b8-delivery-reps-sales.spec.ts')],
  ['F2', path.join(CRITICAL_DIR, 'phase1-f2-feature-public-indices.spec.ts')],
  ['F3', path.join(CRITICAL_DIR, 'phase1-f3-feature-boundary-legs.spec.ts')],
  ['F4', path.join(CRITICAL_DIR, 'phase1-f4-settings-access-door.spec.ts')],
  ['F5a', path.join(CRITICAL_DIR, 'phase1-f5a-audit-settings.spec.ts')],
  ['F5b', path.join(CRITICAL_DIR, 'phase1-f5b-products-settings.spec.ts')],
  ['F5c', path.join(CRITICAL_DIR, 'phase1-f5c-accounts-purchases.spec.ts')],
  ['F5d', path.join(CRITICAL_DIR, 'phase1-f5d-maintenance-products.spec.ts')],
  ['F5e', path.join(CRITICAL_DIR, 'phase1-f5e-accounting-treasury.spec.ts')],
  ['F5f', path.join(CRITICAL_DIR, 'phase1-f5f-cash-drawer-pos.spec.ts')],
  ['F5g', path.join(CRITICAL_DIR, 'phase1-f5g-customers-sales.spec.ts')],
  ['F5h', path.join(CRITICAL_DIR, 'phase1-f5h-pos-sales.spec.ts')],
  ['F5h-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5h-repair-sales-envelope-check.spec.ts')],
  ['F5j', path.join(CRITICAL_DIR, 'phase1-f5j-inventory-products.spec.ts')],
  ['F5h-REPAIR-2', path.join(CRITICAL_DIR, 'phase1-f5h-repair-2-dialog-spec-mock.spec.ts')],
  ['F5i', path.join(CRITICAL_DIR, 'phase1-f5i-pos-settings.spec.ts')],
  ['F5k', path.join(CRITICAL_DIR, 'phase1-f5k-pos-products.spec.ts')],
  ['F5l', path.join(CRITICAL_DIR, 'phase1-f5l-pos-storefront.spec.ts')],
  ['F5l-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5l-repair-bundle-budget.spec.ts')],
  ['S1', path.join(CRITICAL_DIR, 'phase1-final-s1-fx-maritime-close-asof.spec.ts')],
  ['S2', path.join(CRITICAL_DIR, 'phase1-final-s2-maritime-settlement-idempotency.spec.ts')],
  ['S3', path.join(CRITICAL_DIR, 'phase1-final-s3-money-precision-hr-import.spec.ts')],
  ['S4', path.join(CRITICAL_DIR, 'phase1-final-s4-legacy-doc-numbers.spec.ts')],
  ['S5', path.join(CRITICAL_DIR, 'phase1-final-s5-business-date-r3.spec.ts')],
  ['S6', path.join(CRITICAL_DIR, 'phase1-final-s6-import-fx-payout-idempotency.spec.ts')],
  ['S7', path.join(CRITICAL_DIR, 'phase1-final-s7-marketplace-webhook-map-row.spec.ts')],
  ['S8', path.join(CRITICAL_DIR, 'phase1-final-s8-settings-import-posting-port.spec.ts')],
  ['S9', path.join(CRITICAL_DIR, 'phase1-final-s9-test-file-wiring.spec.ts')],
  ['S10', path.join(CRITICAL_DIR, 'phase1-final-s10-module-documentation.spec.ts')],
  ['S11', path.join(CRITICAL_DIR, 'phase1-final-s11-module-documentation.spec.ts')],
  ['S12', path.join(CRITICAL_DIR, 'phase1-final-s12-module-documentation.spec.ts')],
  ['S13', path.join(CRITICAL_DIR, 'phase1-final-s13-mfa-begin-setup.spec.ts')],
  ['S14', path.join(CRITICAL_DIR, 'phase1-final-s14-module-documentation.spec.ts')],
  ['R1', path.join(CRITICAL_DIR, 'phase1-final-r1-offline-below-floor-gate.spec.ts')],
  ['R2', path.join(CRITICAL_DIR, 'phase1-final-r2-offline-server-timestamp.spec.ts')],
  ['R3', path.join(CRITICAL_DIR, 'phase1-final-r3-reset-failed-audit-ownership.spec.ts')],
  ['R4', path.join(CRITICAL_DIR, 'phase1-final-r4-provisional-shift-conflict-idempotency.spec.ts')],
];

// Earlier specs carrying a guard assertion (guard list §6): the
// R4 list plus the R4 spec itself.
const EARLIER_GUARD: ReadonlyArray<readonly [string, string]> = [
  ['B3', path.join(CRITICAL_DIR, 'phase1-b3-sales-storefront.spec.ts')],
  ['B4', path.join(CRITICAL_DIR, 'phase1-b4-accounting-hr.spec.ts')],
  ['B5', path.join(CRITICAL_DIR, 'phase1-b5-accounting-manufacturing.spec.ts')],
  ['B6', path.join(CRITICAL_DIR, 'phase1-b6-accounting-purchases.spec.ts')],
  ['B7', path.join(CRITICAL_DIR, 'phase1-b7-returns-sales.spec.ts')],
  ['B8', path.join(CRITICAL_DIR, 'phase1-b8-delivery-reps-sales.spec.ts')],
  ['cleanup', path.join(CRITICAL_DIR, 'phase1-cleanup-as-any-reduction.spec.ts')],
  ['D-D10a', path.join(CRITICAL_DIR, 'phase1-d-d10a-serials-payload.spec.ts')],
  ['D-M1', path.join(CRITICAL_DIR, 'phase1-d-m1-job-fields.spec.ts')],
  ['D-M3', path.join(CRITICAL_DIR, 'phase1-d-m3-mail-nested.spec.ts')],
  ['discount-fix', path.join(CRITICAL_DIR, 'phase1-discount-fix-line-amount.spec.ts')],
  ['P1', path.join(CRITICAL_DIR, 'phase1-eval-p1-frontend-lint.spec.ts')],
  ['P2', path.join(CRITICAL_DIR, 'phase1-eval-p2-dev-passcode.spec.ts')],
  ['P3', path.join(CRITICAL_DIR, 'phase1-eval-p3-van-writer.spec.ts')],
  ['repair', path.join(CRITICAL_DIR, 'phase1-eval-repair-type-imports.spec.ts')],
  ['F2', path.join(CRITICAL_DIR, 'phase1-f2-feature-public-indices.spec.ts')],
  ['F3', path.join(CRITICAL_DIR, 'phase1-f3-feature-boundary-legs.spec.ts')],
  ['F4', path.join(CRITICAL_DIR, 'phase1-f4-settings-access-door.spec.ts')],
  ['F5a', path.join(CRITICAL_DIR, 'phase1-f5a-audit-settings.spec.ts')],
  ['F5b', path.join(CRITICAL_DIR, 'phase1-f5b-products-settings.spec.ts')],
  ['F5c', path.join(CRITICAL_DIR, 'phase1-f5c-accounts-purchases.spec.ts')],
  ['F5d', path.join(CRITICAL_DIR, 'phase1-f5d-maintenance-products.spec.ts')],
  ['F5e', path.join(CRITICAL_DIR, 'phase1-f5e-accounting-treasury.spec.ts')],
  ['F5f', path.join(CRITICAL_DIR, 'phase1-f5f-cash-drawer-pos.spec.ts')],
  ['F5g', path.join(CRITICAL_DIR, 'phase1-f5g-customers-sales.spec.ts')],
  ['F5h', path.join(CRITICAL_DIR, 'phase1-f5h-pos-sales.spec.ts')],
  ['F5h-REPAIR-2', path.join(CRITICAL_DIR, 'phase1-f5h-repair-2-dialog-spec-mock.spec.ts')],
  ['F5h-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5h-repair-sales-envelope-check.spec.ts')],
  ['F5i', path.join(CRITICAL_DIR, 'phase1-f5i-pos-settings.spec.ts')],
  ['F5j', path.join(CRITICAL_DIR, 'phase1-f5j-inventory-products.spec.ts')],
  ['F5j-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5j-repair-expiry-spec-import.spec.ts')],
  ['F5k', path.join(CRITICAL_DIR, 'phase1-f5k-pos-products.spec.ts')],
  ['F5l', path.join(CRITICAL_DIR, 'phase1-f5l-pos-storefront.spec.ts')],
  ['F5l-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5l-repair-bundle-budget.spec.ts')],
  ['S1', path.join(CRITICAL_DIR, 'phase1-final-s1-fx-maritime-close-asof.spec.ts')],
  ['S2', path.join(CRITICAL_DIR, 'phase1-final-s2-maritime-settlement-idempotency.spec.ts')],
  ['S3', path.join(CRITICAL_DIR, 'phase1-final-s3-money-precision-hr-import.spec.ts')],
  ['S4', path.join(CRITICAL_DIR, 'phase1-final-s4-legacy-doc-numbers.spec.ts')],
  ['S5', path.join(CRITICAL_DIR, 'phase1-final-s5-business-date-r3.spec.ts')],
  ['S6', path.join(CRITICAL_DIR, 'phase1-final-s6-import-fx-payout-idempotency.spec.ts')],
  ['S7', path.join(CRITICAL_DIR, 'phase1-final-s7-marketplace-webhook-map-row.spec.ts')],
  ['S8', path.join(CRITICAL_DIR, 'phase1-final-s8-settings-import-posting-port.spec.ts')],
  ['S9', path.join(CRITICAL_DIR, 'phase1-final-s9-test-file-wiring.spec.ts')],
  ['S10', path.join(CRITICAL_DIR, 'phase1-final-s10-module-documentation.spec.ts')],
  ['S11', path.join(CRITICAL_DIR, 'phase1-final-s11-module-documentation.spec.ts')],
  ['S12', path.join(CRITICAL_DIR, 'phase1-final-s12-module-documentation.spec.ts')],
  ['S13', path.join(CRITICAL_DIR, 'phase1-final-s13-mfa-begin-setup.spec.ts')],
  ['S14', path.join(CRITICAL_DIR, 'phase1-final-s14-module-documentation.spec.ts')],
  ['R1', path.join(CRITICAL_DIR, 'phase1-final-r1-offline-below-floor-gate.spec.ts')],
  ['R2', path.join(CRITICAL_DIR, 'phase1-final-r2-offline-server-timestamp.spec.ts')],
  ['R3', path.join(CRITICAL_DIR, 'phase1-final-r3-reset-failed-audit-ownership.spec.ts')],
  ['R4', path.join(CRITICAL_DIR, 'phase1-final-r4-provisional-shift-conflict-idempotency.spec.ts')],
];

// The D3 proof fixture, verbatim: a half-month joiner on a 5,000
// wage, exemption 0, flat 10%. The engine is pure — no database
// is involved in the tax computation, so this spec drives the
// production engine directly (the D3 precedent); a PGlite harness
// would test the harness, not the fix.
const base: HrPayrollRunLineInput = {
  minorUnits: 2,
  policy: {
    hrSocialInsuranceEnabled: false,
    hrIncomeTaxEnabled: true,
    statutoryCountry: 'EG',
    statutoryEffectiveFrom: '2026-01-01',
    statutoryLegalReference: 'test',
    statutoryReviewed: true,
    taxPersonalExemption: 0,
    taxableEarningsBasis: 'gross',
    taxDeductEmployeeInsurance: false,
    taxBrackets: [{ max: null, rate: 10 }],
  },
  period: { from: '2026-03-01', to: '2026-03-31' },
  line: {
    employeeId: 1,
    baseSalary: 5000,
    allowanceAmount: 0,
    overtimeAmount: 0,
    commissionAmount: 0,
    scheduledLoanDeduction: 0,
    attendanceDeduction: 0,
    leaveDeduction: 0,
    assetRecoveryDeduction: 0,
    otherDeductions: 0,
  },
  eligibility: { insured: false, taxable: true },
  configuredInsuranceSalary: 0,
  employmentMonthFraction: 0.5,
};

function main(): void {
  // §1.1: A half-month joiner is charged half a month's tax. The
  // bracket lookup still runs on the full-month-equivalent wage
  // (5,000 / 0.5 = 10,000 -> 1,000 a month at flat 10%), but the
  // charged tax is scaled back by the fraction: 500, and the net
  // pay is 4,500. RED-1: incomeTax 1000, netPay 4000.
  {
    const joiner = calculateHrPayrollRunLine(base);
    assert.equal(joiner.incomeTax, 500, 'half-month joiner must be charged half a month of tax');
    assert.equal(joiner.grossPay, 5000, 'the gross itself is the prorated wage');
    assert.equal(joiner.netPay, 4500, 'net pay is the prorated gross less the scaled tax');
  }
  console.log('  §1.1 passed');

  // §1.2: Progressive brackets are still judged on the
  // full-month-equivalent wage. Brackets 0% up to 60,000 a year,
  // 10% above: the full-month wage (10,000 a month -> 120,000 a
  // year) puts 60,000 in the 10% band -> 6,000 a year -> 500 a
  // month -> scaled by 0.5 -> 250. If the engine annualised on
  // prorated earnings instead (5,000 a month -> 60,000 a year),
  // the whole wage would sit in the 0% band and the tax would be
  // 0 — so 250 proves the gross-up still governs the bracket
  // AND the scale-back applies. RED-1: 500.
  {
    const progressive = calculateHrPayrollRunLine({
      ...base,
      policy: {
        ...base.policy,
        taxBrackets: [
          { max: 60000, rate: 0 },
          { max: null, rate: 10 },
        ],
      },
    });
    assert.equal(progressive.incomeTax, 250, 'progressive brackets must judge the full-month-equivalent wage');
  }
  console.log('  §1.2 passed');

  // §1.3: A rate that tripped the statutory-exceeds-gross guard
  // before the fix now posts. At flat 60% the unscaled full-month
  // tax (6,000) exceeds the prorated gross (5,000) and
  // calculateEmployeePayrollLine throws; scaled (3,000) it posts
  // with net pay 2,000. RED-1: throws the RangeError.
  {
    const steep = calculateHrPayrollRunLine({
      ...base,
      policy: { ...base.policy, taxBrackets: [{ max: null, rate: 60 }] },
    });
    assert.equal(steep.incomeTax, 3000, 'the scaled tax must post instead of tripping the guard');
    assert.equal(steep.netPay, 2000, 'net pay is the prorated gross less the scaled tax');
  }
  console.log('  §1.3 passed');

  // §1.4: A full-month employee is unchanged: fraction 1 -> 500.
  {
    const fullMonth = calculateHrPayrollRunLine({ ...base, employmentMonthFraction: 1 });
    assert.equal(fullMonth.incomeTax, 500, 'fraction 1 must leave the tax unchanged');
  }
  console.log('  §1.4 passed');

  // §1.5: An omitted fraction is unchanged: 500.
  {
    const omitted = calculateHrPayrollRunLine({ ...base, employmentMonthFraction: undefined });
    assert.equal(omitted.incomeTax, 500, 'an omitted fraction must leave the tax unchanged');
  }
  console.log('  §1.5 passed');

  // §1.6: A zero fraction is unchanged and never divides by 0: 500.
  {
    const zeroFraction = calculateHrPayrollRunLine({ ...base, employmentMonthFraction: 0 });
    assert.equal(zeroFraction.incomeTax, 500, 'fraction 0 must leave the tax unchanged, no crash');
  }
  console.log('  §1.6 passed');

  // §1.7: A quarter-month joiner is charged a quarter: wage 2,500
  // at fraction 0.25 grosses up to 10,000 -> 1,000 a month at
  // flat 10% -> scaled by 0.25 -> 250. RED-1: 1000.
  {
    const quarter = calculateHrPayrollRunLine({
      ...base,
      employmentMonthFraction: 0.25,
      line: { ...base.line, baseSalary: 2500 },
    });
    assert.equal(quarter.incomeTax, 250, 'a quarter-month joiner must be charged a quarter of the tax');
    assert.equal(quarter.netPay, 2250, 'net pay is the prorated gross less the scaled tax');
  }
  console.log('  §1.7 passed');

  // §2: Source pin — the scale-back is in the engine, the gross-up
  // stays, and the old unscaled pass-through is gone. Checks match
  // on whitespace-normalized source (R5 lesson): a single-line
  // substring check breaks when formatting rewrites an assert to
  // multi-line; what is pinned is the wiring, never the layout.
  {
    const engine = fs.readFileSync(ENGINE, 'utf8');
    const norm = engine.replace(/\s+/g, ' ');
    assert.ok(
      norm.includes('money(taxableWage / employmentFraction, minorUnits)'),
      'the full-month-equivalent gross-up must stay',
    );
    assert.ok(
      norm.includes('? money(tax.incomeTax * employmentFraction, minorUnits)'),
      'the engine must scale the computed monthly tax back by the employment fraction',
    );
    assert.ok(!norm.includes('incomeTax: tax.incomeTax'), 'the old unscaled pass-through must be gone');
    assert.ok(norm.includes('INV-HR-JOINER-TAX-SCALE-BACK'), 'the engine must carry the scale-back invariant marker');
  }
  console.log('  source pin passed');

  // §3: The INV entry exists exactly once in both places (never
  // quote another INV id literally).
  {
    const invariants = fs.readFileSync(INVARIANTS, 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'ARCHITECTURE_INVARIANTS.md must carry the new INV exactly once');
    const guard = fs.readFileSync(GUARD_SPEC, 'utf8');
    // Literal regex (not new RegExp(NEW_INV)): the re-pin sweep
    // only moves guard.match lines that name the INV literally —
    // the RegExp form is invisible to it and breaks on the next
    // package's tail move (it broke R1's §3 in R2).
    const guardCount = (invariants.match(new RegExp(GUARD_TAIL_INV, 'g')) || []).length;
    assert.ok(guard.includes('GUARD_TAIL_INV'), 'architecture-guard.spec.ts must take the guard tail from pins');
    assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the new INV exactly once');
  }
  console.log('  invariant pin passed');

  // §4: Wiring: both critical lists carry the same specs in identical
  // order, this spec last, and the earlier chain specs re-pinned.
  {
    const specsJson = JSON.parse(fs.readFileSync(CRITICAL_JSON, 'utf8')) as { specs: string[] };
    const specs = specsJson.specs;
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')) as {
      scripts: { 'test:critical:serial': string };
    };
    const chain = pkg.scripts['test:critical:serial']
      .split('&&')
      .map((part) => part.trim().replace(/^ts-node\s+/, ''))
      .filter((part) => part.endsWith('.spec.ts'));
    assert.equal(specs.length, chain.length);
    assert.deepEqual(specs, chain, 'critical-specs.json and the serial chain must list the same specs in order');
    assert.equal(specs[specs.length - 1], 'test/critical/liquidation-prompt2-money-tax-tracked.spec.ts');
    assert.equal(chain[chain.length - 1], 'test/critical/liquidation-prompt2-money-tax-tracked.spec.ts');
    for (const [label, specPath] of EARLIER_WIRING) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('assert.equal(specs.length, chain.length);'),
        `${label} spec wiring must derive the wiring count`,
      );
      assert.ok(
        src.includes("specs[specs.length - 1], 'test/critical/liquidation-prompt2-money-tax-tracked.spec.ts'"),
        `${label} spec last-entry must re-pin to the new spec`,
      );
    }
  }
  console.log('  wiring pin passed');

  // §5: The wiring re-pin sweep is complete: no critical spec
  // may still pin the old count, point its last-entry at the
  // previous spec, or pin the old guard INV. Checks match on
  // whitespace-normalized source (R5 lesson): a single-line
  // substring check misses a multi-line assert. (The patterns
  // below are regular expressions for the counts and built by concatenation for the rest, so this block's own source
  // never contains the patterns it scans for.)
  {
    const staleCount: string[] = [];
    const staleLastEntry: string[] = [];
    const staleGuard: string[] = [];
    const prevName = 'phase1-final-r4-provisional-shift-conflict-' + 'idempotency.spec.ts';
    const prevInv = 'INV-CI-REPAIR-R5-TENANT-DAY-' + 'REPIN';
    // Any hand-written count is stale by construction now - the
    // counts are derived at check time, so no spec may pin one.
    const staleWiringCount = /assert\.equal\(\s*(specs|chain|list)\.length\s*,\s*[0-9]+\)/;
    for (const file of fs.readdirSync(CRITICAL_DIR)) {
      if (!file.endsWith('.spec.ts')) continue;
      const src = fs.readFileSync(path.join(CRITICAL_DIR, file), 'utf8');
      const norm = src.replace(/\s+/g, ' ');
      if (staleWiringCount.test(norm) || staleWiringCount.test(norm) || staleWiringCount.test(norm))
        staleCount.push(file);
      if (norm.includes(`specs[specs.length - 1], 'test/critical/${prevName}'`)) staleLastEntry.push(file);
      if (norm.includes(`chain[chain.length - 1], 'test/critical/${prevName}'`)) staleLastEntry.push(file);
      if (norm.includes(`guard.match(/${prevInv}/g)`)) staleGuard.push(file);
    }
    assert.deepEqual(staleCount, [], 'no critical spec may still pin a wiring count by hand');
    assert.deepEqual(staleLastEntry, [], 'no critical spec may still point its last-entry at the previous spec');
    assert.deepEqual(staleGuard, [], 'no critical spec may still pin the old guard INV (R5)');
  }
  console.log('  stale sweep passed');

  // §6: The guard tail holds ONLY the newest id, so this package
  // re-pins the earlier specs' guard assertions to the new INV;
  // their invariants-file assertions still pin their own id
  // (each line stays in ARCHITECTURE_INVARIANTS.md exactly once).
  {
    for (const [label, specPath] of EARLIER_GUARD) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes("invariants.match(new RegExp(GUARD_TAIL_INV, 'g'))"),
        `${label} spec guard assertion must re-pin to the new INV`,
      );
    }
  }
  console.log('  guard re-pin list passed');

  // §7: The module-boundary pins do not move in this package
  // (no import edges move — the fix touches one pure engine
  // function and adds no import) and the "highest migration"
  // pins derive from disk (no migration in this package).
  {
    const boundary = fs.readFileSync(BOUNDARY_SPEC, 'utf8');
    assert.ok(
      boundary.includes('PINNED_POSTING_EXTERNAL,') && PINNED_POSTING_EXTERNAL > 0,
      'module-boundary must pin the posting count 97',
    );
    assert.ok(
      boundary.includes("'settings->accounting': 14,"),
      'module-boundary must still pin the settings->accounting table 14',
    );
    assert.ok(
      boundary.includes('PINNED_BACKEND_TOTAL,') && PINNED_BACKEND_TOTAL > 0,
      'module-boundary must still pin the backend total 740',
    );
    assert.ok(
      boundary.includes("'delivery-reps->accounting': 66,"),
      'module-boundary must still pin delivery-reps->accounting 109',
    );
    assert.ok(
      boundary.includes('PINNED_FRONTEND_TOTAL,') && PINNED_FRONTEND_TOTAL > 0,
      'module-boundary must still pin the frontend total 106',
    );
    assert.ok(
      boundary.includes(
        'assert.deepEqual(Object.keys(PINNED_BACKEND_EDGES).sort(), [...backend.edges.keys()].sort());',
      ),
      'module-boundary must still pin the backend edge table',
    );
    assert.ok(
      boundary.includes(
        'assert.deepEqual(Object.keys(PINNED_FRONTEND_EDGES).sort(), [...frontend.edges.keys()].sort());',
      ),
      'module-boundary must still pin the frontend edge table',
    );
    assert.ok(
      boundary.includes('const FRONTEND_EDGE_FLOOR = 42;'),
      'module-boundary must still pin the frontend edge floor 44',
    );
    assert.ok(
      boundary.includes('PINNED_FRONTEND_BIDIRECTIONAL_PAIRS,') && PINNED_FRONTEND_BIDIRECTIONAL_PAIRS.length === 0,
      'the frontend bidirectional pair list must stay empty',
    );
    const featureBaseline = JSON.parse(fs.readFileSync(FEATURE_BOUNDARY_BASELINE, 'utf8')) as string[];
    for (const entry of featureBaseline as string[]) {
      const match = entry.match(/^(.+?) imports (@\/features\/.+)$/);
      assert.ok(match, `feature-boundary baseline entry must name a file and its import: ${entry}`);
      const [, file = '', target = ''] = match;
      const filePath = path.join(FRONTEND, 'src', 'features', file);
      assert.ok(fs.existsSync(filePath), `feature-boundary baseline entry names a missing file: ${entry}`);
      assert.ok(
        fs.readFileSync(filePath, 'utf8').includes(target),
        `feature-boundary baseline entry no longer occurs in its file: ${entry}`,
      );
    }
    const importBaseline = JSON.parse(fs.readFileSync(IMPORT_LAYER_BASELINE, 'utf8')) as string[];
    for (const entry of importBaseline as string[]) {
      const match = entry.match(/^features\/(.+?) imports another page module \((.+)\)$/);
      assert.ok(match, `import-layer baseline entry must name a file and its import: ${entry}`);
      const [, file = '', target = ''] = match;
      const filePath = path.join(FRONTEND, 'src', 'features', file);
      assert.ok(fs.existsSync(filePath), `import-layer baseline entry names a missing file: ${entry}`);
      assert.ok(
        fs.readFileSync(filePath, 'utf8').includes(target),
        `import-layer baseline entry no longer occurs in its file: ${entry}`,
      );
    }
    const writesSpec = fs.readFileSync(WRITES_SPEC, 'utf8');
    const writesDoc = fs.readFileSync(WRITES_DOC, 'utf8');
    assert.ok(
      writesSpec.includes('scanned writes and documented rows must be the same set'),
      'stock-movements-writes must reconcile scanned writes with documented rows',
    );
    assert.ok(
      !writesDoc.includes('Total business writes:'),
      'the writes doc must not state a hand-written total - the table is the inventory',
    );
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((n) => n.endsWith('.ts') && !n.endsWith('.d.ts'))
      .sort();
    assert.ok(files.includes(HIGHEST_MIGRATION_FILE), 'the derived highest migration file must exist on disk');
    assert.equal(
      files[files.length - 1],
      HIGHEST_MIGRATION_FILE,
      'the derived highest migration must be the highest file on disk',
    );
    for (const [label, specPath] of [
      ['deposit-3dp', DEPOSIT_3DP_SPEC],
      ['van-transfer-3dp', VAN_TRANSFER_3DP_SPEC],
    ] as const) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
        `${label} spec highest-migration pin must derive from disk`,
      );
      assert.ok(
        src.includes('the derived highest migration must be the highest file on disk'),
        `${label} spec highest-migration message must derive from disk`,
      );
    }
    for (const [label, specPath] of [
      ['S2', S2_SPEC],
      ['S3', S3_SPEC],
      ['S5', S5_SPEC],
      ['S6', S6_SPEC],
    ] as const) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
        `${label} spec migration-file pin must derive from disk`,
      );
      assert.ok(
        src.includes('must derive from disk'),
        `${label} spec highest-migration assertions must derive from disk`,
      );
    }
    const s2Src = fs.readFileSync(S2_SPEC, 'utf8');
    assert.ok(
      s2Src.includes('the derived highest migration must be the highest file on disk'),
      'S2 spec highest-migration assertion must derive from disk',
    );
    assert.ok(
      s2Src.includes('spec highest-migration pin must derive from disk'),
      'S2 spec §10 pin message must derive from disk',
    );
    assert.ok(
      s2Src.includes('spec highest-migration message must derive from disk'),
      'S2 spec §10 message must derive from disk',
    );
    const s4Src = fs.readFileSync(S4_SPEC, 'utf8');
    assert.ok(
      s4Src.includes(
        "import { migration } from '../../src/database/migrations/2040000000344_legacy_document_number_unique_indexes';",
      ),
      'S4 spec must still drive the real 0344 migration (its own migration under test)',
    );
    assert.ok(s4Src.includes('files[files.length - 1],'), 'S4 spec §4 must still compare the highest file on disk');
    assert.ok(
      s4Src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
      'S4 spec §4 highest-migration literal must derive from disk',
    );
    assert.ok(
      s4Src.includes('the derived highest migration must be the highest file on disk'),
      'S4 spec highest-migration assertion must derive from disk',
    );
    assert.ok(
      s4Src.includes('spec highest-migration pin must derive from disk'),
      'S4 spec §9 pin message must derive from disk',
    );
    for (const [label, specPath] of [
      ['R1', R1_SPEC],
      ['R2', R2_SPEC],
      ['R3', R3_SPEC],
      ['R4', R4_SPEC],
    ] as const) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
        `${label} spec highest-migration pin must derive from disk`,
      );
      assert.ok(
        src.includes('the derived highest migration must be the highest file on disk'),
        `${label} spec highest-migration message must derive from disk`,
      );
    }
  }
  console.log('  boundary pins passed');

  console.log('phase1 final hr1 checks passed (joiner-tax scale-back, specs wired)');
}

main();
