/*
 * Posted document guard.
 *
 * THE RULE: a posted document may change money only together with a
 * reversal and a new posting. This pins, exact and shrink-only, every
 * write that updates a money column of a business document or deletes
 * document rows, and the calls that justify each one.
 */
import { strict as assert } from 'node:assert';
import { scanSourceTree, scanWrites, type Classify } from '../helpers/financial-write-scanner';
import { indexCalls } from '../helpers/call-site-scanner';

const DOCUMENT_TABLES = [
  'sales',
  'purchases',
  'expenses',
  'services',
  'return_documents',
  'customer_payments',
  'supplier_payments',
];
const MONEY_COLUMNS = ['total', 'subtotal', 'amount', 'paid_amount', 'tax_amount', 'discount'];

/** '...' marks a set object the scanner cannot read: reviewed like a money write. */
const documentMoneyWrites: Classify = (op, table, keys) => {
  if (!DOCUMENT_TABLES.includes(table) || op === 'insert') return null;
  if (op === 'delete') return `delete ${table}`;
  const columns = [...keys.keys()].filter((key) => key === '...' || MONEY_COLUMNS.includes(key)).sort();
  return columns.length ? `update ${table} {${columns.join(',')}}` : null;
};

interface Pin {
  writes: string[];
  /** 'file#method:call' that must still be present for the writes to be legitimate. */
  needs?: string[];
}

const MOD = 'backend/src/modules';
const EDIT = 'sales/services/sales-edit-and-cancel';
const PUR = 'purchases/services';
const SETTINGS = 'settings/services';

const PINNED: Record<string, Pin> = {
  // ── money changes with a reversal and a new posting ──
  [`${EDIT}/update-sale.service.ts`]: {
    writes: ['update sales {...,discount,paid_amount,subtotal,tax_amount,total}'],
    needs: [`${EDIT}/update-sale.service.ts#updateSale:postSaleEdit`],
  },
  [`${EDIT}/adjust-sale-payments.service.ts`]: {
    // '...' is the re-frozen customer_balance_snapshot split fields,
    // written in the same reversal + reposting flow.
    writes: ['update sales {...,paid_amount}'],
    needs: [`${EDIT}/adjust-sale-payments.service.ts#adjustSalePayments:postSaleEdit`],
  },
  'services/services.service.ts': {
    writes: ['delete services', 'update services {amount}'],
    needs: [
      'services/services.service.ts#updateService:reverseService',
      'services/services.service.ts#updateService:postService',
      'services/services.service.ts#deleteService:reverseService',
    ],
  },

  // ── settlement tracking: paid_amount follows a payment or voucher that is posted ──
  'accounting/services/payment-allocation.service.ts': {
    writes: ['update purchases {paid_amount}', 'update sales {paid_amount}'],
  },
  'purchases/helpers/supplier-payment-allocation.helper.ts': { writes: ['update purchases {paid_amount}'] },
  [`${PUR}/supplier-payment-schedules.service.ts`]: {
    writes: ['update purchases {paid_amount}'],
    needs: [`${PUR}/supplier-payment-schedules.service.ts#payInstallment:postSupplierPaymentScheduleSettlement`],
  },
  'tradein/tradein.service.ts': {
    writes: ['update sales {paid_amount}'],
    needs: ['tradein/tradein.service.ts#createTransaction:postDomainJournal'],
  },

  // ── documents that were never posted ──
  // Refuses posted, draft and cancelled purchases (see treasury-journal-pairing).
  [`${PUR}/purchases-write-update.service.ts`]: {
    writes: ['update purchases {discount,subtotal,tax_amount,total}'],
  },
  // Removes the draft bill of a purchase order conversion that did not complete.
  [`${PUR}/purchase-orders.service.ts`]: { writes: ['delete purchases'] },
  // Removes the kitchen/online draft sale (status 'draft' in the delete itself).
  'sales/services/create-sale/finalize-sale.ts': { writes: ['delete sales'] },
  'storefront/services/storefront-merchant-orders.service.ts': { writes: ['delete sales'] },
  // Shipment expense accruals, editable only before the goods receipt posts them.
  'import-sales/services/import-shipments.service.ts': { writes: ['update expenses {amount}'] },

  // ── e-invoice status writes: opaque set objects holding eta_/zatca_ columns only ──
  'tax-integration/services/eta-submission/eta-submission.service.ts': { writes: ['update sales {...}'] },
  'tax-integration/services/zatca/zatca-submission.service.ts': { writes: ['update sales {...}'] },

  // ── demo data and tenant reset ──
  [`${SETTINGS}/demo-data/settings-demo-data-clear.ts`]: { writes: ['delete purchases', 'delete sales'] },
  [`${SETTINGS}/demo-data/settings-demo-data-wipe.ts`]: {
    writes: [
      'delete expenses',
      'delete expenses',
      'delete purchases',
      'delete purchases',
      'delete return_documents',
      'delete return_documents',
      'delete sales',
      'delete sales',
    ],
  },
  [`${SETTINGS}/settings-demo-data-wipe-tables.ts`]: {
    writes: [
      'delete customer_payments',
      'delete expenses',
      'delete purchases',
      'delete return_documents',
      'delete sales',
      'delete services',
      'delete supplier_payments',
    ],
  },
};

const PROBES: Array<[string, string[]]> = [
  [`trx.updateTable('sales').set({ total: 1, note });`, ['update sales {total}']],
  [`trx.updateTable('sales').set({ status: 'cancelled' });`, []],
  [`trx.updateTable('sales').set(patch);`, ['update sales {...}']],
  ['sql`update services set name = 1, amount = 2 where id = 3`;', ['update services {amount}']],
  [`trx.deleteFrom('supplier_payments');`, ['delete supplier_payments']],
  [`trx.insertInto('sales').values({ total: 1 });`, []],
];

function main(): void {
  for (const [source, expected] of PROBES) {
    assert.deepEqual(scanWrites(source, documentMoneyWrites), expected, `scanner probe failed: ${source}`);
  }

  const actual = scanSourceTree(documentMoneyWrites);
  const files = new Set([...Object.keys(PINNED).map((file) => `${MOD}/${file}`), ...actual.keys()]);
  for (const file of [...files].sort()) {
    assert.deepEqual(
      actual.get(file) ?? [],
      [...(PINNED[file.replace(`${MOD}/`, '')]?.writes ?? [])].sort(),
      `${file}: money writes on posted documents differ from the pin. A posted document changes money only ` +
        'through a reversal plus a new posting; shrink the pin when a site is removed.',
    );
  }

  const present = new Set(
    indexCalls().map((call) => `${call.file.replace(`${MOD}/`, '')}#${call.method}:${call.callee}`),
  );
  for (const [file, pin] of Object.entries(PINNED)) {
    for (const need of pin.needs ?? []) {
      assert.ok(present.has(need), `${file}: the reversal or posting that justifies this write is gone: ${need}`);
    }
  }

  console.log(`posted document guard passed (files=${actual.size})`);
}

main();
