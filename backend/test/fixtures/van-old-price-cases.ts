/*
 * Offline sales made at the price the phone held before an update, run
 * through the real sale writer. Called by van-price-list-wiring.spec.ts,
 * which owns the schema and the seed helpers.
 */
import assert from 'node:assert/strict';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { signTripPrices } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/van-price-proof.helper';

interface Harness {
  tenant: string;
  account: string;
  makeDb: () => Promise<{ pg: any; db: any }>;
  seedFoundation: (db: any) => Promise<void>;
  seedTrip: (db: any, id: number) => Promise<void>;
  seedProduct: (db: any, id: number, prices: any) => Promise<void>;
  seedCustomer: (db: any, id: number, type: string, priceListId?: number | null) => Promise<void>;
  seedList: (db: any, id: number, opts: any) => Promise<void>;
  seedOffer: (db: any, productId: number, value: number) => Promise<void>;
}

export async function oldPriceSaleCases(h: Harness): Promise<void> {
  process.env.SESSION_SECRET ||= 'van-old-price-spec-secret';
  const { pg, db } = await h.makeDb();
  const alerts: any[] = [];
  const events: any[] = [];
  try {
    await h.seedFoundation(db);
    await h.seedTrip(db, 1);
    // The shared harness schema predates these columns.
    await pg.exec('ALTER TABLE sales ADD COLUMN IF NOT EXISTS client_tx_id text; ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id bigint');
    const audit = {
      log: async () => {},
      logWithExecutor: async (_trx: unknown, action: string, details: string, _actor: unknown, options: any) => {
        if (options?.eventCode === 'VAN_OFFLINE_OLD_PRICE_SALE') alerts.push({ action, ...JSON.parse(details) });
      },
    };
    const radar = {
      recordSuspicionEvent: async (event: any) => events.push(event),
      validateOfflineCreatedAtOrRecord: async (p: any) => (p.offlineCreatedAt ? new Date(p.offlineCreatedAt) : null),
      checkManyInvoicesSamePlace: async () => {},
      getSummary: async () => ({}),
      getEvents: async () => [],
    };
    const posting = new AccountingPostingService({
      ensureForAuth: async () => {},
      ensureForScope: async () => {},
    } as never);
    const service = new VanSalesService(
      db,
      audit as never,
      audit as never,
      posting,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      radar as never,
    );
    (service as any).resolveSystemAuthContext = async () => ({
      userId: 1,
      sessionId: 's',
      username: 's',
      role: 'admin',
      permissions: ['accounting'],
      tenantId: h.tenant,
      accountId: h.account,
    });

    const scope = { tenantId: h.tenant, repId: 1, tripId: 1 };
    const customerId = 9000;
    await h.seedCustomer(db, customerId, 'cash');

    let nextId = 2000;
    const product = async (prices: any = {}) => {
      const id = nextId++;
      await h.seedProduct(db, id, { retail: 100, wholesale: 80, credit: 120, ...prices });
      return id;
    };
    const update = (id: number, values: any) => db.updateTable('products').set(values).where('id', '=', id).execute();

    /** What the phone holds after loading the trip: signed by the server's own code. */
    const proofFor = (productId: number, item: any = {}, list: any = null, signScope = scope) => {
      const inventory: any[] = [
        {
          productId,
          baseRetailPrice: 100,
          wholesalePrice: 80,
          halfWholesalePrice: 0,
          creditPrice: 120,
          offers: [],
          ...item,
        },
      ];
      const lists: any[] = list ? [structuredClone(list)] : [];
      const header = signTripPrices(signScope, inventory, lists, '2026-11-09T06:00:00.000Z');
      return { header, items: inventory, list: lists[0] ?? null };
    };

    let tx = 0;
    const sell = (productId: number, unitPrice: number, proof: any, extra: any = {}) =>
      service.executeFieldSale(1, h.tenant, h.account, {
        tripId: 1,
        customerId,
        paymentMethod: 'cash',
        paidAmount: unitPrice,
        clientTxId: `old-price-${tx++}`,
        offlineCreatedAt: new Date(Date.now() - 60_000).toISOString(),
        items: [{ productId, qty: 1, unitPrice }],
        ...(proof ? { priceProof: JSON.stringify(proof) } : {}),
        ...extra,
      } as never);

    const accepted = async (
      name: string,
      run: () => Promise<any>,
      expected: { total: number; cash: number; credit: number },
    ) => {
      const before = { alerts: alerts.length, events: events.length };
      const res = await run();
      assert.deepEqual({ total: res.total, cash: res.cashPaid, credit: res.creditOwed }, expected, name);
      assert.equal(alerts.length, before.alerts + 1, `${name}: one management alert`);
      assert.equal(events.length, before.events, `${name}: no suspicion event`);
      return res;
    };
    const refused = async (name: string, run: () => Promise<any>) => {
      const before = { alerts: alerts.length, events: events.length };
      await assert.rejects(run(), (e: any) => e.code === 'PRICE_BELOW_AUTHORIZED', name);
      assert.equal(alerts.length, before.alerts, `${name}: no alert`);
      assert.equal(events.length, before.events + 1, `${name}: manipulation event`);
      assert.equal(events.at(-1).eventCode, 'VAN_SUSPICION_PRICE_MANIPULATION', name);
    };
    const paid = (total: number) => ({ total, cash: total, credit: 0 });

    const raised = await product();
    await update(raised, { retail_price: 120 });
    const trip = () =>
      db
        .selectFrom('van_sales_trips')
        .select(['cash_collected', 'credit_sales'])
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();
    const before = await trip();
    const first = await accepted(
      'price raised',
      () => sell(raised, 100, proofFor(raised), { clientTxId: 'replay-1' }),
      paid(100),
    );
    assert.equal(Number((await trip()).cash_collected) - Number(before.cash_collected), 100);
    assert.equal(alerts[0].action, 'بيع أوفلاين بسعر قديم قبل التحديث');
    assert.equal(alerts[0].totalDifference, -20);
    assert.equal(alerts[0].pricesIssuedAt, '2026-11-09T06:00:00.000Z');

    const count = alerts.length;
    const replay = await sell(raised, 100, proofFor(raised), { clientTxId: 'replay-1' });
    assert.equal(replay.saleId, first.saleId, 'replay: one sale');
    assert.equal(alerts.length, count, 'replay: one alert');

    const lowered = await product();
    await update(lowered, { retail_price: 80 });
    await accepted('price lowered', () => sell(lowered, 100, proofFor(lowered)), paid(100));

    const offered = await product();
    const offer = { offerType: 'percent', value: 10, minQty: 1, startDate: '2020-01-01', endDate: '2030-12-31' };
    await accepted('offer removed', () => sell(offered, 90, proofFor(offered, { offers: [offer] })), paid(90));

    const listed = await product();
    await h.seedList(db, 500, { isDefault: true, defaultDiscount: 0 });
    const oldList = { id: 500, type: 'percentage', defaultDiscountPercent: 10, isDefault: true, items: [] };
    await accepted('list rule changed', () => sell(listed, 90, proofFor(listed, {}, oldList)), paid(90));
    await refused('claiming no list was delivered', () =>
      sell(listed, 90, { ...proofFor(listed, {}, oldList), list: null }),
    );
    await db.deleteFrom('price_lists').where('id', '=', 500).execute();

    const onCredit = await product();
    await update(onCredit, { credit_price: 140 });
    await accepted(
      'credit price',
      () => sell(onCredit, 120, proofFor(onCredit), { paymentMethod: 'credit', paidAmount: undefined }),
      { total: 120, cash: 0, credit: 120 },
    );

    const boxed = await product();
    await db
      .insertInto('product_units')
      .values({ tenant_id: h.tenant, product_id: boxed, name: 'carton', multiplier: 12 })
      .execute();
    await update(boxed, { retail_price: 110 });
    await accepted(
      'carton multiplier',
      () =>
        sell(boxed, 1200, proofFor(boxed), {
          items: [{ productId: boxed, qty: 1, unitPrice: 1200, unitName: 'carton', unitMultiplier: 12 }],
        }),
      paid(1200),
    );

    const split = await product();
    await update(split, { credit_price: 150 });
    await accepted(
      'split payment',
      () => sell(split, 120, proofFor(split), { paymentMethod: 'split', paidAmount: 40 }),
      { total: 120, cash: 40, credit: 80 },
    );

    const costly = await product();
    await update(costly, { retail_price: 150, cost_price: 130 });
    await accepted('cost raised with the price', () => sell(costly, 100, proofFor(costly)), paid(100));
    assert.deepEqual(alerts.at(-1).belowCurrentCost, [`Product ${costly}`]);

    const target = await product();
    await update(target, { retail_price: 120 });
    await refused('wrong price', () => sell(target, 70, proofFor(target)));
    const forged = proofFor(target);
    forged.items[0].baseRetailPrice = 70;
    await refused('forged value with a real signature', () => sell(target, 70, forged));
    for (const [name, other] of [
      ['another trip', { ...scope, tripId: 2 }],
      ['another rep', { ...scope, repId: 2 }],
      ['another tenant', { ...scope, tenantId: 'other' }],
    ] as const) {
      await refused(`proof from ${name}`, () => sell(target, 100, proofFor(target, {}, null, other)));
    }
    await refused('no proof', () => sell(target, 100, null));
    await refused('unparsable proof', () => sell(target, 100, null, { priceProof: '{broken' }));

    const quiet = { alerts: alerts.length, events: events.length };
    await assert.rejects(
      sell(target, 100, proofFor(target), { offlineCreatedAt: undefined }),
      (e: any) => e.code === 'VAN_PRICES_UPDATED' && e.getStatus?.() !== 500,
      'online race',
    );
    assert.deepEqual({ alerts: alerts.length, events: events.length }, quiet, 'online race: no event, no alert');
  } finally {
    await db.destroy();
  }
  console.log('15. offline sales at the earlier signed price, passed');
}
