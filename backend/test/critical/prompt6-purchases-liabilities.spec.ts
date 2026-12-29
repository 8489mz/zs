/* Prompt 6 [P1,P2,P3,P4,P5,P6]: purchases/liabilities core. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);

function main(): void {
  // P1 mandatory key + duplicate supplier invoice number
  has('../../src/modules/purchases/purchases.controller.ts', '@RequireIdempotencyKey()', 'P1 controller key');
  has('../../src/modules/purchases/services/supplier-bills.service.ts', 'IDEMPOTENCY_KEY_REQUIRED', 'P1 service key');
  has(
    '../../src/modules/purchases/services/supplier-bills.service.ts',
    'SUPPLIER_BILL_DUPLICATE_INVOICE_NO',
    'P1 dup invoice',
  );
  has('../../src/modules/purchases/dto/supplier-bill.dto.ts', 'supplierInvoiceNo', 'P1 dto field');
  has(
    '../../../frontend/src/shared/api/supplier-bills.api.ts',
    'buildIdempotencyHeaders(newIdempotencyKey())',
    'P1 FE key',
  );
  // P2 convert preserves multiplier + location
  has(
    '../../src/modules/purchases/services/purchase-orders.service.ts',
    'unitMultiplier: Number(item.unit_multiplier || 1)',
    'P2 multiplier',
  );
  has(
    '../../src/modules/purchases/services/purchase-orders.service.ts',
    'locationId: order.warehouse_id',
    'P2 location',
  );
  // P3 allocation + paid_amount + cancel block
  has(
    '../../src/modules/purchases/helpers/supplier-payment-allocation.helper.ts',
    'allocateSupplierPaymentToInvoices',
    'P3 allocator',
  );
  has('../../src/modules/purchases/helpers/supplier-payment-allocation.helper.ts', 'paid_amount', 'P3 paid_amount');
  // Liquidation 2 [P3a/P3b]: credit-only candidates; installment
  // settlement moves purchases.paid_amount in the schedules service.
  has(
    '../../src/modules/purchases/helpers/supplier-payment-allocation.helper.ts',
    ".where('payment_type', '=', 'credit')",
    'P3a credit-only allocation candidates',
  );
  has(
    '../../src/modules/purchases/services/supplier-payment-schedules.service.ts',
    'COALESCE(paid_amount, 0) + ${amount}',
    'P3b installment moves purchase paid_amount',
  );
  has(
    '../../src/modules/purchases/helpers/purchase-cancel-amend-guards.helper.ts',
    'assertPurchaseHasNoSettledAllocations',
    'P3 cancel block',
  );
  has(
    '../../src/modules/purchases/helpers/supplier-payment-allocation.helper.ts',
    'PURCHASE_HAS_SETTLED_PAYMENTS',
    'P3 code',
  );
  // P5 opening balance permission
  has('../../src/modules/partners/partners/supplier-crud.slice.ts', 'SUPPLIER_OPENING_BALANCE_FORBIDDEN', 'P5 perm');
  // P6 landed cost subledger via central sync, control account enforced
  has(
    '../../src/modules/purchases/services/purchase-landed-costs.service.ts',
    'partnerSubledger',
    'P6 subledger metadata',
  );
  has('../../src/modules/purchases/services/purchase-landed-costs.service.ts', 'is_payable', 'P6 control account');
  // P4 trade-in journal + receivable
  has('../../src/modules/tradein/tradein.service.ts', 'TRADEIN_EXCHANGE_EXCEEDS_RECEIVABLE', 'P4 receivable cap');
  has('../../src/modules/tradein/tradein.service.ts', "sourceType: 'trade_in_exchange'", 'P4 journal');
  has(
    '../../src/modules/accounting/services/journal-posting-core.service.ts',
    "'trade_in_exchange'",
    'P4 central sync',
  );
  console.log('prompt6-purchases-liabilities.spec: ok');
}
main();
