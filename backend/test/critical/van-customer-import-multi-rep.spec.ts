/*
Van customer-import package (items 1-6 + template round-trip):
drives the REAL SettingsImportCustomers on PGlite.

1. Multi-rep reps column (comma-separated names) links every
   registered rep; the shop is assigned to all of them.
2. Per-rep visit days ("أحمد: الإثنين، الخميس | محمد: الثلاثاء")
   store metadata.rep_schedules in the customer-screen model; each
   rep's days gate only his own schedule. Plain days keep working.
3. An unregistered/typo rep name warns with the sheet row + name,
   the customer still imports unlinked, and re-importing after
   registering the rep links him without duplicating the customer.
4. Shop owner name + second mobile import into metadata.
5. Legacy single visit-day column + old rep column still import.
6. Round-trip: the real «جملة وتوزيع (فان)» template definition
   (frontend van-customer-template.json) feeds its example rows
   through the real import — accepted, reps linked, per-rep days
   stored, and every template column lands in a stored field (no
   orphan column the system would silently drop).
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { SettingsImportCustomers } from '../../src/modules/settings/services/settings-import/settings-import-customers';
import { customerRouteOrNameAssignment } from '../../src/modules/delivery-reps/rep-target/rep-ids.slice';
import { parseCustomerRepAssignment } from '../../src/modules/settings/services/settings-import/customer-rep-assignment';
import { isCustomerScheduledForDay } from '../../src/modules/delivery-reps/van-routes-schedule.util';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const AUTH = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 7,
  username: 'admin',
  permissions: ['settings'],
} as unknown as AuthContext;

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const openingBalances: Array<{ customerId: number; amount: number }> = [];
  try {
    await pg.exec(`
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text,
        address text, customer_type text, credit_limit numeric DEFAULT 0, company_name text, tax_number text,
        balance numeric DEFAULT 0, store_credit_balance numeric DEFAULT 0, metadata text,
        is_active boolean DEFAULT true, updated_at timestamptz);
      CREATE TABLE delivery_representatives (id bigserial PRIMARY KEY, tenant_id text, name text,
        is_active boolean DEFAULT true);
      INSERT INTO delivery_representatives (id, tenant_id, name) VALUES
        (11, 't1', 'أحمد محمود'), (12, 't1', 'محمد علي'), (13, 't2', 'أحمد محمود');
    `);
    const importer = new SettingsImportCustomers(db as never, { log: async () => {} } as never, {
      scope: () => ({ tenantId: 't1', accountId: 'a1' }) as never,
      tenantFields: () => ({ tenant_id: 't1', account_id: 'a1' }),
      addCustomerOpeningBalance: async (_trx, customerId, amount) => {
        openingBalances.push({ customerId, amount });
      },
      addCustomerOpeningStoreCredit: async () => {},
    });
    const customerByPhone = async (phone: string) => {
      const rows = (
        await sql<{
          id: number;
          name: string;
          customer_type: string;
          credit_limit: string;
          company_name: string;
          tax_number: string;
          address: string;
          metadata: string;
        }>`
          SELECT id, name, customer_type, credit_limit, company_name, tax_number, address, metadata
          FROM customers WHERE tenant_id = 't1' AND phone = ${phone}
        `.execute(db)
      ).rows;
      assert.equal(rows.length, 1, `exactly one customer for phone ${phone}`);
      return { ...rows[0], meta: JSON.parse(rows[0].metadata) as Record<string, any> };
    };

    // 1+2+4: multi-rep, per-rep days, owner name, second mobile.
    const multi = await importer.importCustomers(
      [
        {
          'اسم العميل / المحل (إجباري)': 'سوبرماركت النور',
          'رقم الموبايل': '01000000011',
          'اسم صاحب المحل': 'الحاج نور',
          'رقم موبايل تاني': '01000000012',
          'المندوبون المسؤولون': 'أحمد محمود، محمد علي',
          'أيام الزيارة': 'أحمد محمود: الإثنين، الخميس | محمد علي: الثلاثاء',
        },
      ],
      AUTH,
    );
    assert.equal(multi.inserted, 1);
    assert.deepEqual(multi.warnings, [], 'registered reps produce no warning');
    const nour = await customerByPhone('01000000011');
    assert.deepEqual(nour.meta.assigned_rep_ids, [11, 12], 'both reps linked (tenant-scoped, not t2)');
    assert.equal(nour.meta.assigned_rep_id, 11);
    assert.deepEqual(nour.meta.rep_schedules, [
      { repId: 11, repName: 'أحمد محمود', days: ['الإثنين', 'الخميس'] },
      { repId: 12, repName: 'محمد علي', days: ['الثلاثاء'] },
    ]);
    assert.deepEqual(nour.meta.visit_days, ['الإثنين', 'الخميس', 'الثلاثاء'], 'union kept for unified reads');
    assert.equal(nour.meta.owner_name, 'الحاج نور');
    assert.equal(nour.meta.phone2, '01000000012');
    const ahmedDays = nour.meta.rep_schedules[0].days as string[];
    const mohamedDays = nour.meta.rep_schedules[1].days as string[];
    assert.equal(isCustomerScheduledForDay(ahmedDays, 'monday'), true);
    assert.equal(isCustomerScheduledForDay(ahmedDays, 'tuesday'), false, 'Ahmed does not see the shop on Mohamed day');
    assert.equal(isCustomerScheduledForDay(mohamedDays, 'tuesday'), true);
    assert.equal(isCustomerScheduledForDay(mohamedDays, 'thursday'), false);

    // 5: legacy sheet — old single visit-day column + old rep column.
    const legacy = await importer.importCustomers(
      [
        {
          'اسم العميل / المحل (إجباري)': 'بقالة قديمة',
          'رقم الموبايل': '01000000021',
          'يوم الزيارة الأسبوعي': 'الأحد',
          'المندوب المسؤول / المخصص': 'محمد علي',
        },
      ],
      AUTH,
    );
    assert.equal(legacy.inserted, 1);
    assert.deepEqual(legacy.warnings, []);
    const old = await customerByPhone('01000000021');
    assert.deepEqual(old.meta.assigned_rep_ids, [12]);
    assert.deepEqual(old.meta.visit_days, ['الأحد']);
    assert.equal(old.meta.visit_day, 'الأحد');

    // 3: typo rep name warns with row + name; customer imports;
    // registering the rep and re-importing links, no duplicate.
    const typoRow = {
      'اسم العميل / المحل (إجباري)': 'محل التحذير',
      'رقم الموبايل': '01000000031',
      'المندوبون المسؤولون': 'أحمد محمود، سعيد الغلط',
      'أيام الزيارة': 'السبت',
    };
    const warned = await importer.importCustomers([typoRow], AUTH);
    assert.equal(warned.inserted, 1, 'customer imports despite the unlinked rep');
    assert.deepEqual(warned.unlinkedReps, [{ row: 2, customerName: 'محل التحذير', repName: 'سعيد الغلط' }]);
    assert.equal((warned.warnings as string[]).length, 1);
    assert.ok((warned.warnings as string[])[0].includes('سعيد الغلط'));
    assert.ok((warned.warnings as string[])[0].includes('الصف 2'));
    const beforeLink = await customerByPhone('01000000031');
    assert.deepEqual(beforeLink.meta.assigned_rep_ids, [11], 'known rep linked, typo rep not');

    await pg.exec(`INSERT INTO delivery_representatives (id, tenant_id, name) VALUES (14, 't1', 'سعيد الغلط')`);
    const relinked = await importer.importCustomers([typoRow], AUTH);
    assert.equal(relinked.inserted, 0, 're-import does not duplicate the customer');
    assert.equal(relinked.updated, 1);
    assert.deepEqual(relinked.warnings, [], 'warning clears once the rep is registered');
    const afterLink = await customerByPhone('01000000031');
    assert.equal(afterLink.id, beforeLink.id, 'same customer record');
    assert.deepEqual(afterLink.meta.assigned_rep_ids, [11, 14], 'rep linked on re-import');

    // 6: round-trip the real template definition through the import.
    const template = JSON.parse(
      readFileSync(join(__dirname, '../../../frontend/src/features/settings/van-customer-template.json'), 'utf8'),
    ) as { headers: string[]; rows: Array<Array<string | number>> };
    assert.equal(
      template.headers.filter((header) => header.includes('يوم الزيارة الأسبوعي')).length,
      0,
      'new template carries one visit-days column, not the duplicated pair',
    );
    const templateRows = template.rows.map((row) =>
      Object.fromEntries(template.headers.map((header, index) => [header, row[index]])),
    );
    const roundTrip = await importer.importCustomers(templateRows, AUTH);
    assert.equal(roundTrip.inserted, 2, 'template examples accepted by the real import');
    assert.deepEqual(roundTrip.warnings, [], 'template example reps are registered and link');
    assert.deepEqual(roundTrip.unlinkedReps, []);

    const amal = await customerByPhone('01012345678');
    assert.equal(amal.name, 'سوبرماركت الأمل');
    assert.equal(amal.meta.owner_name, 'الحاج محمود الأمل');
    assert.equal(amal.meta.phone2, '01098765432');
    assert.equal(amal.meta.route, 'خط الهرم');
    assert.equal(amal.meta.district, 'العشرين');
    assert.equal(amal.address, 'شارع فيصل الرئيسي بجوار بنك مصر');
    assert.deepEqual(amal.meta.assigned_rep_ids, [11, 12], 'template multi-rep example links both reps');
    assert.deepEqual(amal.meta.rep_schedules, [
      { repId: 11, repName: 'أحمد محمود', days: ['الإثنين', 'الخميس'] },
      { repId: 12, repName: 'محمد علي', days: ['الثلاثاء'] },
    ]);
    assert.equal(amal.meta.route_sequence, 1);
    assert.equal(amal.meta.customer_code, 'CUST-1001');
    assert.ok(String(amal.meta.location_url).includes('maps.google.com'));
    assert.equal(amal.meta.price_tier, 'جملة');
    assert.equal(amal.meta.category, 'سوبرماركت');
    assert.equal(amal.customer_type, 'credit');
    assert.equal(Number(amal.credit_limit), 5000);
    assert.equal(amal.company_name, 'شركة الأمل للتجارة');
    assert.equal(amal.tax_number, '300123456700003');
    assert.equal(amal.meta.notes, 'عميل جملة أسبوعي');
    assert.ok(
      openingBalances.some((entry) => entry.customerId === Number(amal.id) && entry.amount === 1200),
      'template opening balance reaches the opening-balance leg',
    );

    const baraka = await customerByPhone('01198765432');
    assert.deepEqual(baraka.meta.assigned_rep_ids, [12], 'single-rep example links');
    assert.deepEqual(baraka.meta.visit_days, ['الأحد', 'الأربعاء'], 'plain days example stores unified days');
    assert.deepEqual(baraka.meta.rep_schedules, [], 'plain form is the unified schedule');
    assert.equal(baraka.meta.owner_name, 'أبو يوسف');
    assert.equal(baraka.customer_type, 'cash');

    // INV-VAN-IMPORT-REP-LINK-HEAL (Emad live 2026-12-26): sheet
    // imported before reps registered -> no assigned ids, yet route
    // "عربية 9471" / stored rep name must surface the customer to
    // that rep (exclusive), shared route stays shared, explicit ids
    // stay authoritative, other plate sees nothing.
    assert.equal(
      customerRouteOrNameAssignment({ route: 'عربية 9471', routes: ['عربية 9471'] }, 'بيتر مجدي', '9471'),
      'exclusive',
    );
    assert.equal(
      customerRouteOrNameAssignment({ routes: ['عربية 1961', 'عربية 9471'] }, 'بيتر مجدي', '9471'),
      'shared',
    );
    assert.equal(customerRouteOrNameAssignment({ assigned_rep_names: ['بيتر مجدي'] }, 'بيتر مجدي', ''), 'exclusive');
    assert.equal(
      customerRouteOrNameAssignment({ route: 'عربية 9471', assigned_rep_ids: [99] }, 'بيتر مجدي', '9471'),
      null,
    );
    assert.equal(customerRouteOrNameAssignment({ route: 'عربية 1961' }, 'بيتر مجدي', '9471'), null);
    // Spelling variant of the rep name still links at import.
    const variant = parseCustomerRepAssignment({
      repsCell: 'بيتر مجدى',
      visitDaysCell: '',
      legacyVisitDayCell: '',
      reps: [{ id: 5, name: 'بيتر مجدي' }],
    });
    assert.deepEqual(
      variant.linkedReps.map((r) => r.id),
      [5],
      'Arabic spelling variant links',
    );

    console.log('van-customer-import-multi-rep.spec: ok');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
