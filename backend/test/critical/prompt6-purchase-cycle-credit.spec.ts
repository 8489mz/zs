/* Prompt 6 [P7-P12,P14-P18]: purchase cycle + credit discipline. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { exceedsCreditLimit, isCreditUnlimited } from '../../src/common/utils/customer-credit-limit';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);
const lacks = (rel: string, needle: string, label: string) => assert.ok(!read(rel).includes(needle), label);

function main(): void {
  // P7 GRN draft blocked + PO freeze
  lacks(
    '../../src/modules/purchases/services/goods-receipt-create.service.ts',
    "'draft', 'confirmed'",
    'P7 no draft GRN',
  );
  has('../../src/modules/purchases/services/purchase-orders.service.ts', 'PO_HAS_GRN', 'P7 PO freeze');
  has('../../src/modules/purchases/services/purchase-orders.service.ts', 'PO_ALREADY_INVOICED', 'P7 invoiced freeze');
  // P8 over-receipt approval
  has('../../src/modules/purchases/services/goods-receipt-post.service.ts', 'اعتماد مدير', 'P8 approval');
  // P9/P10 receive-goods
  has(
    '../../src/modules/purchases/services/purchases-write-receive-goods.service.ts',
    'RECEIPT_SERVICE_STOCK_DATA',
    'P9 service exclusion',
  );
  has(
    '../../src/modules/purchases/services/purchases-write-receive-goods.service.ts',
    'upsertInventoryBatchFromReceipt',
    'P9 batch update',
  );
  has(
    '../../src/modules/purchases/helpers/receive-goods-serials.helper.ts',
    'RECEIPT_SERIAL_COUNT_MISMATCH',
    'P10 count',
  );
  has(
    '../../src/modules/purchases/helpers/receive-goods-serials.helper.ts',
    'RECEIPT_SERIAL_ALREADY_IN_STOCK',
    'P10 dup in_stock',
  );
  // P11 creation validation
  has(
    '../../src/modules/purchases/helpers/purchase-create-validation.helper.ts',
    'PURCHASE_LIFECYCLE_INVALID',
    'P11 lifecycle',
  );
  has(
    '../../src/modules/purchases/helpers/purchase-create-validation.helper.ts',
    'PURCHASE_CURRENCY_UNKNOWN',
    'P11 currency',
  );
  has(
    '../../src/modules/purchases/helpers/purchase-create-validation.helper.ts',
    'PURCHASE_TAX_RATE_INVALID',
    'P11 tax',
  );
  // P12 advance remainder only
  has(
    '../../src/modules/purchases/services/purchases-write-supplier-payments.service.ts',
    'SUPPLIER_ADVANCE_PURCHASE_REQUIRED',
    'P12 purchase required',
  );
  has(
    '../../src/modules/purchases/helpers/supplier-payment-allocation.helper.ts',
    'SUPPLIER_ADVANCE_EXCEEDS_INVOICE_REMAINDER',
    'P12 remainder',
  );
  // P14 no maritime auto-match
  lacks(
    '../../src/modules/purchases/services/purchases-write-customer-payments.service.ts',
    'Smart Auto-Match',
    'P14 no auto-match',
  );
  // P15 address/financial permissions
  lacks('../../src/modules/partners/partners.controller.ts', 'AllowAuthenticated', 'P15 no AllowAuthenticated');
  has(
    '../../src/modules/partners/partners.controller.ts',
    "@RequireAnyPermission('customers', 'sales', 'pos')",
    'P15 read perm',
  );
  // P16 explicit unlimited (pure helper proof)
  assert.equal(isCreditUnlimited(undefined), true, 'P16 legacy absent + zero limit = unlimited');
  assert.equal(isCreditUnlimited(undefined, 100), false, 'P16 legacy absent + positive limit stays capped');
  assert.equal(exceedsCreditLimit(150, 100, undefined), true, 'P16 legacy positive limit blocks overage');
  assert.equal(isCreditUnlimited(false), false, 'P16 explicit false');
  assert.equal(exceedsCreditLimit(100, 0, false), true, 'P16 zero limit blocks');
  assert.equal(exceedsCreditLimit(100, 0, true), false, 'P16 unlimited allows');
  assert.equal(exceedsCreditLimit(50, 100, false), false, 'P16 within limit');
  has('../../src/common/utils/partner-ledger-writer.ts', 'credit_unlimited', 'P16 writer flag');
  // P17 RFQ duplicate PO
  has('../../src/modules/purchases/services/purchase-rfqs.service.ts', 'converted_po_id', 'P17 dup PO guard');
  // P18 repricing permission + invoice link
  has('../../src/modules/purchases/purchases.controller.ts', 'pricingCenterManage', 'P18 pricing perm');
  has(
    '../../src/modules/purchases/services/margin-protection.service.ts',
    'REPRICING_PRODUCT_NOT_ON_INVOICE',
    'P18 invoice link',
  );
  console.log('prompt6-purchase-cycle-credit.spec: ok');
}
main();
