import assert from 'node:assert/strict';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { PurchaseOrdersService } from '../../src/modules/purchases/services/purchase-orders.service';

const auth: AuthContext = {
  tenantId: 'tenant-a',
  accountId: 'tenant-a',
  userId: 1,
  username: 'approver',
  role: 'admin',
  permissions: [],
  sessionId: 'test',
};

type DeleteRecord = { table: string; wheres: Array<[string, string, unknown]> };

/**
 * Fake-builder harness driving the real convertToBill saga. The order,
 * bill and bill items are mutable state; deletes and transaction entries
 * are recorded so the compensating-delete guard can be asserted exactly.
 */
function makeHarness(options: { bill: any; grnBill?: any; onCreate?: (state: { order: any; bill: any }) => void }) {
  const order: any = {
    id: 7,
    tenant_id: 'tenant-a',
    account_id: 'tenant-a',
    supplier_id: 9,
    order_number: 'PO-7',
    status: 'confirmed',
    total_amount: 210,
    discount_amount: 0,
    tax_amount: 10,
    converted_purchase_id: null,
  };
  const items = [{ id: 17, product_id: 31, quantity: 2, unit_cost: 100, unit_name: 'piece' }];
  const bill = options.bill;
  const billItems = [{ id: 61, product_id: 31, po_item_id: null as number | null }];
  const deletes: DeleteRecord[] = [];
  let transactions = 0;
  let payload: any;
  let key = '';

  const db: any = {
    selectFrom: (table: string) => {
      const wheres: Array<[string, string, unknown]> = [];
      const builder: any = {
        selectAll: () => builder,
        select: () => builder,
        where: (col: string, op: string, value: unknown) => {
          wheres.push([col, op, value]);
          return builder;
        },
        orderBy: () => builder,
        forUpdate: () => builder,
        executeTakeFirst: async () => {
          if (table === 'purchase_orders') return order;
          if (table === 'purchases') {
            // The GRN-bill probe is the only purchases read filtering on
            // lifecycle_status = 'grn_bill'; the compensation read is not.
            if (wheres.some(([col, , value]) => col === 'lifecycle_status' && value === 'grn_bill')) {
              return options.grnBill;
            }
            return bill.deleted ? undefined : bill;
          }
          return undefined;
        },
        execute: async () => (table === 'purchase_order_items' ? items : table === 'purchase_items' ? billItems : []),
      };
      return builder;
    },
    updateTable: (table: string) => {
      let values: any;
      const builder: any = {
        set: (input: any) => {
          values = input;
          return builder;
        },
        where: () => builder,
        execute: async () => {
          if (table === 'purchases') Object.assign(bill, values);
          if (table === 'purchase_items') Object.assign(billItems[0], values);
          if (table === 'purchase_orders') Object.assign(order, values);
          return [{ numUpdatedRows: 1n }];
        },
      };
      return builder;
    },
    deleteFrom: (table: string) => {
      const wheres: Array<[string, string, unknown]> = [];
      const record = () => {
        deletes.push({ table, wheres });
        if (table === 'purchases') bill.deleted = true;
        return [{ numDeletedRows: 1n }];
      };
      const builder: any = {
        where: (col: string, op: string, value: unknown) => {
          wheres.push([col, op, value]);
          return builder;
        },
        execute: async () => record(),
        executeTakeFirst: async () => record()[0],
      };
      return builder;
    },
    transaction: () => ({
      execute: async (callback: (trx: any) => Promise<unknown>) => {
        transactions += 1;
        return callback(db);
      },
    }),
  };
  const purchasesWrite = {
    createPurchase: async (input: any, _auth: AuthContext, idempotencyKey: string) => {
      payload = input;
      key = idempotencyKey;
      options.onCreate?.({ order, bill });
      return { purchaseId: bill.id };
    },
  };
  const service = new PurchaseOrdersService(db, purchasesWrite as any, {} as any);
  return {
    service,
    order,
    bill,
    billItems,
    deletes,
    get transactions() {
      return transactions;
    },
    get payload() {
      return payload;
    },
    get key() {
      return key;
    },
  };
}

async function main(): Promise<void> {
  // Happy path: conversion links the draft bill and converts the PO; a
  // sequential second conversion is rejected before any delete.
  {
    const h = makeHarness({ bill: { id: 51, po_id: null, status: 'draft', lifecycle_status: 'purchase_order' } });
    const result = await h.service.convertToBill(7, auth);
    assert.equal(result.convertedPurchaseId, 51);
    assert.equal(h.payload.supplierId, 9);
    assert.equal(h.payload.items[0].qty, 2);
    assert.equal(h.payload.items[0].cost, 100);
    assert.equal(h.payload.taxRate, 5);
    assert.equal(h.payload.lifecycleStatus, 'purchase_order');
    assert.equal(h.key, 'purchase-order-conversion-7');
    assert.equal(h.bill.po_id, 7);
    assert.equal(h.billItems[0].po_item_id, 17);
    assert.equal(h.order.status, 'converted_to_bill');
    assert.equal(h.order.converted_purchase_id, 51);
    await assert.rejects(() => h.service.convertToBill(7, auth));
    assert.deepEqual(h.deletes, [], 'a rejected re-conversion deletes nothing');
  }

  // Loser replay: this attempt read the PO as confirmed, but a concurrent
  // winner converted it first and the shared idempotency key replayed the
  // WINNER's bill (51) to the loser. Linking fails on the converted
  // status; the compensating delete must NOT touch the winner's bill,
  // its items, or the idempotency record.
  {
    const h = makeHarness({
      bill: { id: 51, po_id: null, status: 'draft', lifecycle_status: 'purchase_order' },
      onCreate: ({ order, bill }) => {
        order.status = 'converted_to_bill';
        order.converted_purchase_id = 51;
        bill.po_id = 7;
      },
    });
    await assert.rejects(() => h.service.convertToBill(7, auth), /تغيرت حالة أمر الشراء/);
    assert.deepEqual(h.deletes, [], 'the loser must not delete the winner invoice or its idempotency record');
    assert.equal(h.bill.deleted, undefined, 'winner bill survives');
    assert.equal(h.order.converted_purchase_id, 51, 'PO stays converted to the winner bill');
  }

  // Own orphan: linking fails (a GRN bill already exists) while the PO is
  // still unconverted and the created bill is this attempt's unlinked
  // draft. Compensation deletes items + bill + the idempotency record
  // atomically (one transaction), so a retry can recreate instead of
  // replaying a committed record pointing at a deleted purchase.
  {
    const h = makeHarness({
      bill: { id: 52, po_id: null, status: 'draft', lifecycle_status: 'purchase_order' },
      grnBill: { id: 99 },
    });
    await assert.rejects(() => h.service.convertToBill(7, auth), /محاضر استلام/);
    assert.equal(h.transactions, 2, 'linking transaction + exactly one compensating transaction');
    assert.deepEqual(
      h.deletes.map((d) => d.table),
      ['purchase_items', 'purchases', 'operation_executions'],
      'own orphan bill, its items and its idempotency record are deleted together',
    );
    const idempotencyDelete = h.deletes[2];
    assert.ok(
      idempotencyDelete.wheres.some(
        ([col, , value]) => col === 'idempotency_key' && value === 'purchase-order-conversion-7',
      ),
      'the conversion idempotency key is cleared',
    );
    assert.ok(
      idempotencyDelete.wheres.some(([col, , value]) => col === 'operation_type' && value === 'purchase_create'),
      'only the purchase_create record is cleared',
    );
    assert.ok(
      idempotencyDelete.wheres.some(([col, , value]) => col === 'document_id' && value === '52'),
      'only the record for this bill is cleared',
    );
    assert.equal(h.bill.deleted, true, 'own orphan draft is deleted');
  }

  // Converted by ANOTHER invoice: the PO winner is bill 99, this attempt
  // created its own orphan draft 52. The winner-check must not shield the
  // orphan: 52 and its idempotency record are cleaned, 99 is never named
  // in any delete.
  {
    const h = makeHarness({
      bill: { id: 52, po_id: null, status: 'draft', lifecycle_status: 'purchase_order' },
      onCreate: ({ order }) => {
        order.status = 'converted_to_bill';
        order.converted_purchase_id = 99;
      },
    });
    await assert.rejects(() => h.service.convertToBill(7, auth), /تغيرت حالة أمر الشراء/);
    assert.deepEqual(
      h.deletes.map((d) => d.table),
      ['purchase_items', 'purchases', 'operation_executions'],
      'own orphan is cleaned even when another invoice won the PO',
    );
    assert.ok(
      h.deletes.every((d) => !d.wheres.some(([, , value]) => value === 99 || value === '99')),
      'the winner invoice 99 is never a delete target',
    );
    assert.equal(h.order.converted_purchase_id, 99, 'PO stays converted to the winner bill');
  }

  console.log('purchase-order-conversion.spec: ok');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
