/*
INV-VAN-DUPLICATE-COLLECTION-WARNING (2026-12-27, live duplicate:
a rep entered 500 twice for the same customer nine minutes apart;
each entry was a separate manual collection, so the dedup layers
correctly posted both and the drawer showed a surplus).

Pins: a second field collection for the same customer + same
amount on the same tenant day is refused 409
VAN_DUPLICATE_COLLECTION_TODAY naming the first receipt, and
NOTHING posts; the same payload with confirmDuplicateCollection
posts (a real second payment stays possible); a reversed original
does not warn; offline sync (offlineCreatedAt) is exempt so the
outbox never poisons; a different amount does not warn.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';

function chainable(terminal: Record<string, any>) {
  const builder: any = {};
  for (const key of ['selectAll', 'select', 'where', 'forUpdate', 'innerJoin', 'orderBy', 'limit']) {
    builder[key] = () => builder;
  }
  Object.assign(builder, terminal);
  return builder;
}

interface Fixture {
  candidates: any[];
  reversedIds: number[];
}

function buildService(fixture: Fixture, internalCalls: any[]) {
  const db: any = {
    selectFrom: (table: string) => {
      if (table === 'settings') {
        // tenantBaseCurrency reads EGP; getTenantTimezone reads the
        // same table for key=timezone — either answer is safe here
        // (an invalid zone falls back to Africa/Cairo).
        return chainable({ executeTakeFirst: async () => ({ value: 'EGP' }) });
      }
      if (table === 'currency_exchange_rates') {
        return chainable({ execute: async () => [] });
      }
      if (table === 'customers') {
        return chainable({ executeTakeFirst: async () => ({ name: 'محمصه دهب', balance: 2200 }) });
      }
      if (table === 'journal_entries') {
        const wheres: any[][] = [];
        const builder = chainable({
          executeTakeFirst: async () => {
            const sourceId = wheres.find((w) => w[0] === 'source_id')?.[2];
            return fixture.reversedIds.includes(Number(sourceId)) ? { id: 99 } : null;
          },
        });
        const originalWhere = builder.where;
        builder.where = (...args: any[]) => {
          wheres.push(args);
          return originalWhere(...args);
        };
        return builder;
      }
      if (table === 'customer_payments') {
        const wheres: any[][] = [];
        const builder = chainable({
          executeTakeFirst: async () => null,
          execute: async () => {
            const amount = wheres.find((w) => w[0] === 'amount')?.[2];
            const channel = wheres.find((w) => w[0] === 'payment_channel')?.[2];
            return fixture.candidates.filter(
              (c) => Number(c.amount) === Number(amount) && c.payment_channel === channel,
            );
          },
        });
        const originalWhere = builder.where;
        builder.where = (...args: any[]) => {
          wheres.push(args);
          return originalWhere(...args);
        };
        return builder;
      }
      throw new Error(`unexpected query on table ${table}`);
    },
  };
  const service = Object.create(VanSalesService.prototype);
  service.db = db;
  service.recordFieldCollectionInternal = async (...args: any[]) => {
    internalCalls.push(args);
    return {
      ok: true,
      receiptNo: 'COL-NEW',
      amount: 500,
      customerName: 'محمصه دهب',
      previousBalance: 2200,
      newBalance: 1700,
    };
  };
  return service;
}

function clearCaches() {
  (VanSalesService as any).recentCollectionsCache?.clear?.();
  (VanSalesService as any).inFlightCollectionPromises?.clear?.();
}

const FIRST = {
  id: 41,
  amount: 500,
  payment_channel: 'cash',
  note: 'سند تحصيل ميداني (#COL-261226-0034)',
  created_at: new Date(),
};

async function drive(fixture: Fixture, payload: any) {
  clearCaches();
  const internalCalls: any[] = [];
  const service = buildService(fixture, internalCalls);
  try {
    const result = await service.recordFieldCollection(7, 't1', 'a1', payload);
    return { result, error: null as any, internalCalls };
  } catch (error: any) {
    return { result: null, error, internalCalls };
  }
}

async function main(): Promise<void> {
  const base = { tripId: 11, customerId: 21, amount: 500, paymentMethod: 'cash' as const, clientTxId: 'tx-new-1' };

  // Same customer + amount today -> 409 warning naming the first
  // receipt, executor never runs (nothing posts).
  {
    const { error, internalCalls } = await drive({ candidates: [FIRST], reversedIds: [] }, { ...base });
    assert.equal(error?.code, 'VAN_DUPLICATE_COLLECTION_TODAY');
    assert.equal(error?.statusCode ?? error?.status, 409);
    assert.match(String(error?.message), /COL-261226-0034/);
    assert.equal(internalCalls.length, 0, 'warned collection must not post');
  }

  // Confirmed second payment -> posts.
  {
    const { result, error, internalCalls } = await drive(
      { candidates: [FIRST], reversedIds: [] },
      { ...base, clientTxId: 'tx-new-2', confirmDuplicateCollection: true },
    );
    assert.equal(error, null);
    assert.equal(result.ok, true);
    assert.equal(internalCalls.length, 1);
  }

  // Reversed original -> no warning.
  {
    const { result, error, internalCalls } = await drive(
      { candidates: [FIRST], reversedIds: [41] },
      { ...base, clientTxId: 'tx-new-3' },
    );
    assert.equal(error, null);
    assert.equal(result.ok, true);
    assert.equal(internalCalls.length, 1);
  }

  // Offline sync replay -> exempt (nobody present to confirm).
  {
    const { result, error, internalCalls } = await drive(
      { candidates: [FIRST], reversedIds: [] },
      { ...base, clientTxId: 'tx-new-4', offlineCreatedAt: new Date().toISOString() },
    );
    assert.equal(error, null);
    assert.equal(result.ok, true);
    assert.equal(internalCalls.length, 1);
  }

  // Different amount -> no warning.
  {
    const { result, error, internalCalls } = await drive(
      { candidates: [FIRST], reversedIds: [] },
      { ...base, clientTxId: 'tx-new-5', amount: 300 },
    );
    assert.equal(error, null);
    assert.equal(result.ok, true);
    assert.equal(internalCalls.length, 1);
  }

  console.log('van-duplicate-collection-warning: all assertions passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
