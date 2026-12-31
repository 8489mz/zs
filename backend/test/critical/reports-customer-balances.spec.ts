import { strict as assert } from 'node:assert';
import { ReportsService } from '../../src/modules/reports/reports.service';

type RowMap = Record<string, unknown[]>;

class FakeQuery {
  constructor(private readonly rows: unknown[]) {}
  select(): this {
    return this;
  }
  where(): this {
    return this;
  }
  innerJoin(): this {
    return this;
  }
  leftJoin(): this {
    return this;
  }
  orderBy(): this {
    return this;
  }
  groupBy(): this {
    return this;
  }
  limit(): this {
    return this;
  }
  execute(): Promise<unknown[]> {
    return Promise.resolve(this.rows);
  }
  executeTakeFirst(): Promise<unknown> {
    return Promise.resolve(this.rows[0]);
  }
}

class FakeDb {
  constructor(private readonly data: RowMap) {}
  selectFrom(table: string): FakeQuery {
    return new FakeQuery(this.data[table] || []);
  }
}

(async () => {
  const service = new ReportsService(
    new FakeDb({
      customers: [
        { id: 1, name: 'A', phone: '1', balance: 0, credit_limit: 500, metadata: { assigned_rep_id: 7 } },
        { id: 2, name: 'B', phone: '2', balance: 200, credit_limit: 300, metadata: {} },
        { id: 3, name: 'C', phone: '3', balance: 0, credit_limit: 900, metadata: {} },
      ],
      customer_ledger: [
        { customer_id: 1, balance_total: 150 },
        { customer_id: 2, balance_total: -50 },
        { customer_id: 3, balance_total: 400 },
      ],
      delivery_representatives: [{ id: 7 }],
      sales: [{ customer_id: 3, delivery_rep_id: 7 }],
    }) as never,
  );

  const result = await service.customerBalances({}, { tenantId: 'tenant-a', accountId: 'account-a' } as never);
  const customers = (result.customers as any[]) || [];
  const summary = result.summary as any;

  assert.equal(customers.length, 2);
  assert.equal(customers[0].id, '1');
  assert.equal(customers[0].balance, 150);
  assert.equal(customers[0].availableCredit, 350);
  assert.equal(summary.totalBalance, 550);

  // INV-BALANCES-REP-VEHICLE-SCOPE: vehicle location scopes to the
  // rep's assigned + served customers only (A and C), never everyone.
  const scoped = await service.customerBalances(
    { locationId: 1961 } as never,
    { tenantId: 'tenant-a', accountId: 'account-a' } as never,
  );
  const scopedCustomers = (scoped.customers as any[]) || [];
  assert.deepEqual(scopedCustomers.map((c) => c.id).sort(), ['1', '3']);
  assert.equal((scoped.summary as any).totalBalance, 550);

  console.log('reports-customer-balances.spec: ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
