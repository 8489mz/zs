/*
Closure batch 2 [A3]: ETA issuer data comes from tenant/branch
settings only (address, activity code, tax id, name, branch,
governate, city, building, country); any missing mandatory field
rejects with a clear named error, zero hardcoded fallbacks, and
document.totalAmount must match sale.total within 0.01 or the
send is rejected before any ETA call.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EtaSerializerService } from '../../src/modules/tax-integration/services/eta-serializer/eta-serializer.service';

const FULL_SETTINGS: Array<{ key: string; value: string }> = [
  { key: 'companyName', value: 'Acme Trading' },
  { key: 'address', value: '12 Nile Street' },
  { key: 'country', value: 'EG' },
  { key: 'etaGovernate', value: 'Giza' },
  { key: 'etaRegionCity', value: 'Dokki' },
  { key: 'etaBuildingNumber', value: '12' },
  { key: 'etaBranchId', value: '3' },
  { key: 'etaActivityCode', value: '4711' },
];

function drive(
  settingsRows: Array<{ key: string; value: string }>,
  saleOverrides: Record<string, unknown> = {},
  branchRow: Record<string, unknown> | null = null,
) {
  const sale = {
    id: 7,
    doc_no: 'INV-7',
    status: 'posted',
    customer_id: null,
    customer_name: 'Cash',
    created_at: new Date('2026-12-01T10:00:00.000Z'),
    tax_rate: 14,
    tax_amount: 14,
    prices_include_tax: false,
    discount: 0,
    delivery_fee: 0,
    service_charge: 0,
    tip_amount: 0,
    total: 114,
    ...saleOverrides,
  };
  const items = [
    {
      qty: 1,
      unit_price: 100,
      product_id: 11,
      product_name: 'Widget',
      line_total: 100,
      net_line_total: 100,
      allocated_discount: 0,
      allocated_tax: 14,
    },
  ];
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
      if (table === 'settings') return chainable(settingsRows);
      if (table === 'tenants') return chainable({ business_name: 'Acme Trading' });
      if (table === 'branches') return chainable(branchRow);
      return chainable(null);
    },
  };
  svc.taxSettings = { getSettings: async () => null };
  return svc.serializeSaleToEtaFormat('tenant-1', 7) as Promise<any>;
}

async function main(): Promise<void> {
  // Every issuer field is the configured one, nothing invented.
  const doc = await drive(FULL_SETTINGS);
  assert.equal(doc.issuer.name, 'Acme Trading');
  assert.equal(doc.issuer.id, '123456789');
  assert.equal(doc.issuer.address.street, '12 Nile Street');
  assert.equal(doc.issuer.address.governate, 'Giza');
  assert.equal(doc.issuer.address.regionCity, 'Dokki');
  assert.equal(doc.issuer.address.buildingNumber, '12');
  assert.equal(doc.issuer.address.branchID, '3');
  assert.equal(doc.issuer.address.country, 'EG');
  assert.equal(doc.taxpayerActivityCode, '4711');
  assert.equal(doc.totalAmount, 114);

  // Branch record code wins over the etaBranchId setting.
  const branchDoc = await drive(FULL_SETTINGS, { branch_id: 5 }, { code: 'BR-9' });
  assert.equal(branchDoc.issuer.address.branchID, 'BR-9');

  // Each missing mandatory issuer field rejects, naming the field.
  for (const missing of [
    'address',
    'country',
    'etaGovernate',
    'etaRegionCity',
    'etaBuildingNumber',
    'etaActivityCode',
  ]) {
    await assert.rejects(
      drive(FULL_SETTINGS.filter((row) => row.key !== missing)),
      new RegExp(missing),
      `missing ${missing} rejects naming it`,
    );
  }
  await assert.rejects(
    drive(FULL_SETTINGS.filter((row) => row.key !== 'etaBranchId')),
    /etaBranchId/,
    'missing branch rejects',
  );
  await assert.rejects(
    drive(FULL_SETTINGS.map((row) => (row.key === 'address' ? { ...row, value: '   ' } : row))),
    /address/,
    'blank address rejects like missing',
  );

  // Total mismatch beyond one piastre rejects before ETA; within
  // 0.01 passes.
  await assert.rejects(drive(FULL_SETTINGS, { total: 115 }), /لا يطابق إجمالي الفاتورة/);
  await assert.rejects(drive(FULL_SETTINGS, { total: 113.98 }), /لا يطابق إجمالي الفاتورة/);
  const within = await drive(FULL_SETTINGS, { total: 114.01 });
  assert.equal(within.totalAmount, 114);
  await assert.rejects(drive(FULL_SETTINGS, { total: null }), /لا يطابق إجمالي الفاتورة/);

  // Zero hardcoded issuer fallbacks remain in the serializer.
  const source = readFileSync(
    join(__dirname, '../../src/modules/tax-integration/services/eta-serializer/eta-serializer.service.ts'),
    'utf8',
  );
  for (const forbidden of ["'Cairo'", "'4620'", "'Local Street'", "branchID: '0'", "buildingNumber: '1'"]) {
    assert.ok(!source.includes(forbidden), `serializer must not hardcode ${forbidden}`);
  }
  console.log('closure-batch2-a3-eta-issuer-settings.spec: ok');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
