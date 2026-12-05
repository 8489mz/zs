/*
 * Journal rep attribution (Round 10 A13, second half of the internal
 * code labels invariant).
 *
 * THE GAP: field-collection journal lines read only "تحصيل ميداني
 * بواسطة مندوب" — no rep name, cost centre "-". The posting layer
 * never received the rep: postVanFieldCollection params carried
 * amount/customer/branch/location/payment and no repId, the lines
 * set no costCenterId, and the journal list joined only users.
 *
 * THE RULE: callers thread repId (plus repName / costCenterId where
 * they already hold them) into postVanFieldCollection and the
 * sibling van slices; the slice resolves the rep name from
 * delivery_representatives when only the id was threaded and stamps
 * it on the header and every line, with the cost centre on the
 * lines when supplied. The pooled custody partner fields stay
 * 'none' by design — attribution rides in the descriptions and in
 * the journal-list rep/cost-centre resolution. Prospective only.
 *
 * HARNESS: the real PostVanFieldCollectionSlice with bound deps and
 * a fake queryable (settings/currency for the book digits, no
 * existing entry, one delivery representative), asserting the exact
 * lines handed to insertPostedJournal; plus source pins for the
 * sibling threading and the journal-list join. Run:
 *   npx ts-node test/critical/journal-rep-attribution.spec.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PostVanFieldCollectionSlice } from '../../src/modules/accounting/services/van-and-delivery-posting/post-van-field-collection.slice';

const REPO_ROOT = resolve(__dirname, '../../..');
const AUTH: any = { userId: 7, tenantId: 't-a13', accountId: 'a-a13', role: 'admin', username: 'admin' };

function fakeQueryable(rep: { name: string; full_name: string | null } | undefined) {
  return {
    selectFrom(table: string) {
      const chain: any = {
        select: () => chain,
        where: () => chain,
        executeTakeFirst: async () => {
          if (table === 'settings') return { value: 'EGP' };
          if (table === 'delivery_representatives') return rep;
          return undefined; // journal_entries: no existing entry
        },
        execute: async () => [], // currency_exchange_rates: no base rows
      };
      return chain;
    },
  } as any;
}

function makeSlice(captured: { params?: any }) {
  return new PostVanFieldCollectionSlice({
    ensureTenantFoundation: async () => undefined,
    toMoney: (value: unknown) => Math.round(Number(value || 0) * 100) / 100,
    getTenantAccountingSettings: async () => ({ customer_receivable_account_id: 1130, bank_account_id: 1120 }),
    resolveSystemAccountByCode: async (_q: any, _t: string, code: string) => Number(code),
    resolveAccountWithFallback: async (_q: any, _t: string, configured: any, fallback: string) =>
      Number(configured || fallback),
    insertPostedJournal: async (_q: any, params: any) => {
      captured.params = params;
      return 99;
    },
  } as any);
}

async function main(): Promise<void> {
  // 1. repId threaded, name resolved from delivery_representatives:
  // header + both lines carry the rep name, cost centre stamped,
  // pooled partner fields unchanged.
  {
    const captured: { params?: any } = {};
    const slice = makeSlice(captured);
    const result = await slice.postVanFieldCollection(
      fakeQueryable({ name: 'محسن', full_name: null }),
      555,
      { amount: 250, customerId: 42, branchId: 1, locationId: 2, paymentMethod: 'cash', repId: 9, costCenterId: 31 },
      AUTH,
    );
    assert.equal(result.posted, true);
    assert.equal(captured.params.description, 'قيد تحصيل ميداني #555 - المندوب محسن');
    assert.equal(captured.params.lines.length, 2);
    for (const line of captured.params.lines) {
      assert.ok(line.description.includes('المندوب محسن'), `line must name the rep: ${line.description}`);
      assert.equal(line.costCenterId, 31, 'line must carry the cost centre');
    }
    assert.equal(captured.params.lines[0].partnerType, 'none', 'pooled custody leg partner stays none');
    assert.equal(captured.params.lines[0].partnerId, null);
    assert.equal(captured.params.lines[1].partnerType, 'customer');
    assert.equal(captured.params.lines[1].partnerId, 42);
    assert.equal(captured.params.lines[0].debit, 250);
    assert.equal(captured.params.lines[1].credit, 250);
  }

  // 2. repName threaded by the caller wins; no rep lookup needed
  // (the fake returns no rep row) and no cost centre is invented.
  {
    const captured: { params?: any } = {};
    const slice = makeSlice(captured);
    await slice.postVanFieldCollection(
      fakeQueryable(undefined),
      556,
      {
        amount: 100,
        customerId: 42,
        branchId: null,
        locationId: null,
        paymentMethod: 'cash',
        repId: 9,
        repName: 'محسن',
      },
      AUTH,
    );
    assert.ok(captured.params.description.includes('المندوب محسن'));
    for (const line of captured.params.lines) {
      assert.ok(line.description.includes('المندوب محسن'));
      assert.equal(line.costCenterId ?? null, null, 'no cost centre supplied, none stamped');
    }
  }

  // 3. No rep threaded (legacy caller): descriptions unchanged.
  {
    const captured: { params?: any } = {};
    const slice = makeSlice(captured);
    await slice.postVanFieldCollection(
      fakeQueryable(undefined),
      557,
      { amount: 100, customerId: 42, branchId: null, locationId: null, paymentMethod: 'cash' },
      AUTH,
    );
    assert.equal(captured.params.description, 'قيد تحصيل ميداني #557');
    assert.equal(captured.params.lines[0].description, 'تحصيل ميداني بواسطة مندوب - عهدة نقدية');
  }

  // 4. Sibling threading pins: every van slice accepts the
  // attribution params and stamps them; verified callers thread
  // the rep they already hold.
  {
    const slices = [
      'post-van-trip-settlement.slice.ts',
      'post-van-stock-transfer.slice.ts',
      'post-van-field-return.slice.ts',
      'post-van-damaged-swap.slice.ts',
      'post-rep-shortage-cash-collection.slice.ts',
      'post-rep-shortage-waiver.slice.ts',
      'post-delivery-rep-settlement.slice.ts',
    ];
    for (const name of slices) {
      const src = readFileSync(
        resolve(REPO_ROOT, 'backend/src/modules/accounting/services/van-and-delivery-posting', name),
        'utf8',
      );
      assert.ok(src.includes('repId?: number | null'), `${name} must accept repId`);
      assert.ok(src.includes('resolveRepAttributionName'), `${name} must resolve the rep name`);
      assert.ok(src.includes('stampRepAttribution') || src.includes('repSuffix'), `${name} must stamp the attribution`);
    }
    const callers: Array<[string, string]> = [
      [
        'backend/src/modules/delivery-reps/services/van-collections-and-swaps/record-field-collection.slice.ts',
        'repName: auditActor.repName',
      ],
      ['backend/src/modules/delivery-reps/services/van-trip-lifecycle/settle-trip.service.ts', 'repId: Number(repId)'],
      [
        'backend/src/modules/delivery-reps/services/van-trip-lifecycle/trip-open-load.service.ts',
        'repId: Number(repId)',
      ],
      [
        'backend/src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts',
        'repId: ret.rep_id ? Number(ret.rep_id) : null',
      ],
      [
        'backend/src/modules/delivery-reps/services/van-collections-and-swaps/approve-damaged-swap.slice.ts',
        'repId: swap.rep_id ? Number(swap.rep_id) : null',
      ],
      [
        'backend/src/modules/delivery-reps/services/van-rep-financial-ledger/settle-rep-financial-item.slice.ts',
        'repId: item.rep_id ? Number(item.rep_id) : null',
      ],
      [
        'backend/src/modules/delivery-reps/delivery-reps-settlements.service.ts',
        'repId: sale.delivery_rep_id ? Number(sale.delivery_rep_id) : null',
      ],
    ];
    for (const [path, needle] of callers) {
      assert.ok(readFileSync(resolve(REPO_ROOT, path), 'utf8').includes(needle), `${path} must thread the rep`);
    }
  }

  // 5. Journal list resolves rep + cost centre (join to
  // delivery_representatives) and returns them on each entry.
  {
    const src = readFileSync(
      resolve(REPO_ROOT, 'backend/src/modules/accounting/services/accounting-journals-read.service.ts'),
      'utf8',
    );
    assert.ok(src.includes('delivery_representatives'), 'journal list must join delivery_representatives');
    assert.ok(
      src.includes("je.source_type = 'van_field_collection'"),
      'field collections resolve via customer_payments',
    );
    assert.ok(src.includes('repName:'), 'list entries must carry repName');
    assert.ok(src.includes('costCenterName:'), 'list entries must carry costCenterName');
  }

  console.log('journal-rep-attribution: all cases passed');
}

main()
  .then(async () => {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
