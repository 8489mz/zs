/* Prompt 5 [A2, A3, A4, A5, A6]: ETA/ZATCA submission state lock,
 * issuer truth, charges + single discount in ETA totals, VAT
 * tenant-timezone bounds, exempt classification, negative net VAT
 * consistent across sections. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EtaSerializerService } from '../../src/modules/tax-integration/services/eta-serializer/eta-serializer.service';
import { nextDayKey } from '../../src/modules/tax-integration/services/vat-declaration/vat-declaration.service';
import { tenantDayStartInstant } from '../../src/common/utils/tenant-timezone.util';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function driveEta(sale: Record<string, unknown>, items: Array<Record<string, unknown>>) {
  function chainable(result: unknown) {
    const q: any = {
      select: () => q,
      selectAll: () => q,
      where: () => q,
      execute: async () => result,
      executeTakeFirst: async () => result,
      executeTakeFirstOrThrow: async () => result,
    };
    return q;
  }
  const svc: any = Object.create(EtaSerializerService.prototype);
  svc.db = {
    selectFrom: (table: string) => {
      if (table === 'sales') return chainable(sale);
      if (table === 'sale_items') return chainable(items);
      if (table === 'tenant_tax_settings')
        return chainable([{ provider: 'ETA_EGYPT', tax_id: '123456789', is_active: true }]);
      if (table === 'settings')
        return chainable([
          { key: 'companyName', value: 'Test Co' },
          { key: 'address', value: '1 Main St' },
          { key: 'country', value: 'EG' },
          { key: 'etaGovernate', value: 'Cairo' },
          { key: 'etaRegionCity', value: 'Nasr City' },
          { key: 'etaBuildingNumber', value: '1' },
          { key: 'etaBranchId', value: '0' },
          { key: 'etaActivityCode', value: '4711' },
        ]);
      if (table === 'tenants') return chainable({ business_name: 'Test Co' });
      return chainable(null);
    },
  };
  svc.taxSettings = { getSettings: async () => null };
  return svc.serializeSaleToEtaFormat('tenant-1', 7) as Promise<any>;
}

async function main(): Promise<void> {
  // Charges included, discount counted once, total matches GL total.
  const doc = await driveEta(
    {
      id: 7,
      doc_no: 'INV-7',
      status: 'posted',
      customer_id: null,
      customer_name: 'Cash',
      created_at: new Date('2026-12-01T10:00:00.000Z'),
      tax_rate: 14,
      tax_amount: 15.4, // item tax 14 + service tax 1.4
      prices_include_tax: false,
      discount: 20,
      delivery_fee: 30,
      service_charge: 10,
      tip_amount: 0,
      total: 155.4, // 100 net + 15.4 tax + 30 delivery + 10 service
    },
    [
      {
        qty: 1,
        unit_price: 120,
        product_id: 11,
        product_name: 'Widget',
        line_total: 120,
        net_line_total: 100,
        allocated_discount: 20,
        allocated_tax: 14,
      },
    ],
  );
  assert.equal(doc.issuer.name, 'Test Co');
  assert.equal(doc.issuer.id, '123456789');
  assert.equal(doc.totalDiscountAmount, 20, 'discount once');
  assert.equal(doc.totalItemsDiscountAmount, 20);
  assert.equal(doc.totalAmount, 155.4, 'lines + delivery + service + tax');
  assert.equal(doc.taxTotals[0].amount, 15.4);
  assert.ok(doc.invoiceLines.some((line: any) => line.internalCode === 'DELIVERY-FEE'));
  assert.ok(doc.invoiceLines.some((line: any) => line.internalCode === 'SERVICE-CHARGE'));

  // Submission state lock pins.
  const eta = read('../../src/modules/tax-integration/services/eta-submission/eta-submission.service.ts');
  assert.ok(eta.includes('.forUpdate()') && eta.includes("'valid', 'submitted', 'approved'"), 'ETA lock check');
  assert.ok(eta.includes(".where('eta_uuid', 'is', null)"), 'eta_uuid never overwritten');
  assert.ok(eta.includes(".where('eta_status', 'not in'"), 'approved never flipped to failed');
  const zatca = read('../../src/modules/tax-integration/services/zatca/zatca-submission.service.ts');
  assert.ok(zatca.includes('.forUpdate()') && zatca.includes("'cleared', 'reported', 'warning'"), 'ZATCA lock check');
  assert.ok(zatca.includes("eb('zatca_status', 'not in'"), 'approved ZATCA never flipped');

  // VAT bounds in tenant timezone: Cairo midnight is 22:00 UTC prev day (EET).
  assert.equal(tenantDayStartInstant('2026-12-01', 'Africa/Cairo').toISOString(), '2026-11-30T22:00:00.000Z');
  assert.equal(tenantDayStartInstant('2026-12-01', 'UTC').toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(nextDayKey('2026-12-31'), '2027-01-01');

  const vat = read('../../src/modules/tax-integration/services/vat-declaration/vat-declaration.service.ts');
  assert.ok(vat.includes('tenantDayStartInstant(fromDayKey, timeZone)'), 'tenant-tz bounds');
  assert.ok(vat.includes("tax_treatment', '') = 'exempt'"), 'exempt classification');
  assert.ok(!vat.includes('Math.max(0, totalOutputVat)'), 'negative output VAT not clamped');
  assert.ok(!vat.includes('Math.max(0, totalInputVat)'), 'negative input VAT not clamped');
  assert.ok(vat.includes('total_output_vat: totalOutputVat'), 'consistent sections');
  console.log('prompt5-tax-eta-zatca-vat.spec: ok');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
