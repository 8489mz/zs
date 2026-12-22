/*
 * Prompt 8 [X11-X13] maintenance/services/import: mandatory maintenance
 * ticket idempotency + branch/location/customer validation, services
 * delete canDelete permission, mandatory partner capital dedup key.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { ServicesService } from '../../src/modules/services/services.service';
import { ImportProjectsPartnersService } from '../../src/modules/import-sales/services/import-projects-partners.service';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

async function main(): Promise<void> {
  // X11 route + FE key wiring.
  const maintenanceController = read('../../src/modules/maintenance/maintenance.controller.ts');
  assert.ok(maintenanceController.includes('@UseInterceptors(IdempotencyInterceptor)'), 'X11 interceptor on create');
  assert.ok(maintenanceController.includes('@RequireIdempotencyKey()'), 'X11 mandatory key marker');
  const createSlice = read('../../src/modules/maintenance/maintenance/create-ticket.slice.ts');
  assert.ok(createSlice.includes('assertTenantOwnsIds'), 'X11 tenant validation');
  assert.ok(createSlice.includes('MAINTENANCE_LOCATION_BRANCH_MISMATCH'), 'X11 location branch match');
  const feApi = read('../../../frontend/src/features/maintenance/api/maintenance.api.ts');
  assert.ok(feApi.includes("'x-idempotency-key': idempotencyKey"), 'X11 FE sends key');
  const feModal = read('../../../frontend/src/features/maintenance/components/MaintenanceCreateTicketModal.tsx');
  assert.ok(feModal.includes('createKeyRef'), 'X11 FE stable key per ticket attempt');

  // X12 route permission + service defense-in-depth.
  const servicesController = read('../../src/modules/services/services.controller.ts');
  assert.ok(servicesController.includes("@RequirePermissions('canDelete')"), 'X12 canDelete route');
  const services = new ServicesService({} as never, {} as never, {} as never, {} as never, {} as never);
  const salesOnly = {
    tenantId: 't1',
    accountId: 'a1',
    role: 'cashier',
    userId: 2,
    username: 'cashier',
    permissions: ['services', 'sales'],
  } as unknown as AuthContext;
  await assert.rejects(services.deleteService(1, salesOnly), /PERMISSION_DENIED/);

  // X13 mandatory keys drive the real partner service.
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE import_partners (id bigserial PRIMARY KEY, tenant_id text, name text, profit_share_percentage numeric DEFAULT 0, capital_amount numeric DEFAULT 0, withdrawn_profit numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
      CREATE TABLE import_partner_ledger (id bigserial PRIMARY KEY, tenant_id text, partner_id bigint, type text, amount numeric, transaction_date timestamptz, note text, created_by bigint, idempotency_key text, created_at timestamptz DEFAULT NOW());
      INSERT INTO import_partners (id, tenant_id, name, capital_amount) VALUES (1,'t1','Partner',1000);
    `);
    const partners = new ImportProjectsPartnersService({
      db: db as never,
      resolveTenantAccount: async () => 1,
      verifyAndConsumeApprovalRequest: async () => undefined,
      generatePeriodProfitReport: async () => undefined,
    });
    await assert.rejects(
      partners.recordCapitalTransaction('t1', 1, '1', {
        type: 'DEPOSIT',
        amount: 100,
        date: '2026-12-22',
        accountId: '24',
      }),
      /مفتاح عدم التكرار إلزامي/,
      'X13 capital movement without key rejects',
    );
    await assert.rejects(
      partners.createPartner('t1', 1, 'New Partner', 10, 500, '24'),
      /مفتاح عدم التكرار إلزامي/,
      'X13 opening capital without key rejects',
    );
    const ledger = await sql<{ n: string }>`SELECT COUNT(*) AS n FROM import_partner_ledger`.execute(db);
    assert.equal(Number(ledger.rows[0].n), 0, 'no ledger row from keyless attempts');
    const fePartners = read('../../../frontend/src/features/import-sales/api/shipments/shipments-partners.ts');
    assert.ok((fePartners.match(/idempotencyKey: keyRef\.current/g) || []).length >= 2, 'X13 FE sends keys');
    console.log('prompt8-maintenance-services-import.spec: ok');
  } finally {
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
