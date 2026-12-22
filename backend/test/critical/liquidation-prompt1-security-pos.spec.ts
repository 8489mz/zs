/*
Liquidation prompt 1 (2026-12-22): seven fixes, each driven against
the real code so removing the fix turns this spec red.

1. SA3 Zip Slip — backup archive paths with ../, absolute paths,
   backslashes or another tenant's folder refuse the restore with
   BACKUP_UNSAFE_ENTRY_PATH, before any file is written.
2. SA2 Paymob — subscription activation accepts only a captured
   (capture or standalone), non-auth, non-refunded, non-voided,
   non-pending success.
3. 5-2 peer guard — a same-rank admin cannot change a peer's
   username/phone or kick their sessions; self and higher rank can.
4. F8 deploy rollback — verified pm2 stop before backup/migrations/
   DB revert, loopback preflight health before external traffic.
5. POS online coupon — approved online terms resolved server-side
   (effectiveTerms) net against the cashier discount gate in the POS
   path, where no caller terms are passed.
6. S1 modifier 0-price — a bare product modifier is priced from the
   DB retail price, never the client; unpriced products reject.
7. S4 unit price key — an approved online price binds to product AND
   sale unit, so a carton is never sold at the piece price.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import AdmZip from 'adm-zip';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { parseAndVerifyBackupPayload } from '../../src/modules/settings/services/settings-backup-parse';
import { restoreBackupFiles } from '../../src/modules/settings/services/settings-backup-desktop';
import { PaymobGatewayService } from '../../src/modules/tenant-subscription/gateways/paymob.gateway';
import { UsersService } from '../../src/modules/users/users.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { ComputeTotalsAndGatesService } from '../../src/modules/sales/services/create-sale/compute-totals-and-gates';
import { SalesStockAndPricingHelper } from '../../src/modules/sales/services/sales-stock-and-pricing.helper';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import {
  rewriteModifierPrices,
  type ModifierPriceTruth,
} from '../../src/modules/sales/helpers/restaurant-modifier-contract.helper';
import { SalesWriteService, approvedUnitPriceKey } from '../../src/modules/sales/services/sales-write.service';
import { tenantUploadFolder } from '../../src/core/uploads/tenant-purchase-files';

const ROOT = resolve(__dirname, '../../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

/* 1 — SA3 Zip Slip */
function backupZip(entryNames: string[]): Buffer {
  const database = JSON.stringify({
    meta: { version: '1', exportedAt: '2026-12-22', source: 'spec', tenantId: 'tenant-a', accountId: 'a' },
    tables: {
      users: [{ id: 1, tenant_id: 'tenant-a' }],
      // Closure SA3: the only legitimate archive file is a purchase
      // attachment referenced by the envelope's own rows.
      purchase_attachments: [{ id: 1, tenant_id: 'tenant-a', file_url: 'photo.jpg' }],
    },
  });
  const manifest = JSON.stringify({
    formatVersion: '1',
    databaseChecksumSha256: crypto.createHash('sha256').update(database).digest('hex'),
  });
  const zip = new AdmZip();
  zip.addFile('backup-manifest.json', Buffer.from(manifest));
  zip.addFile('database.json', Buffer.from(database));
  // AdmZip sanitizes ../ on addFile; rename a placeholder entry so
  // the archive really carries the crafted path a hostile backup
  // would (verified: the renamed entry round-trips verbatim).
  entryNames.forEach((name, index) => {
    zip.addFile(`placeholder-${index}.txt`, Buffer.from('x'));
    zip.getEntries()[zip.getEntries().length - 1].entryName = name;
  });
  return zip.toBuffer();
}

async function testZipSlip(): Promise<void> {
  const ok = await parseAndVerifyBackupPayload(
    backupZip([`uploads/${tenantUploadFolder('tenant-a')}/purchases/photo.jpg`]),
  );
  assert.equal(ok.files.length, 1, 'legit referenced tenant purchase entry parses');
  // The pre-closure general tenant-folder entry is no longer legit:
  // unreferenced / outside the purchases folder refuses whole.
  await assert.rejects(
    () => parseAndVerifyBackupPayload(backupZip(['uploads/tenant-a/photo.jpg'])),
    /BACKUP_UNSAFE_ENTRY_PATH/,
    'general tenant-folder entry must refuse the restore',
  );

  for (const evil of [
    'uploads/tenant-a/../tenant-b/evil.txt',
    'uploads/../../etc/evil.txt',
    '/etc/evil.txt',
    'uploads\\tenant-a\\evil.txt',
    'uploads/tenant-b/evil.txt',
    'C:/evil.txt',
  ]) {
    await assert.rejects(
      () => parseAndVerifyBackupPayload(backupZip([evil])),
      /BACKUP_UNSAFE_ENTRY_PATH/,
      `archive entry ${evil} must refuse the restore`,
    );
  }

  const root = mkdtempSync(join(tmpdir(), 'zs-liq1-'));
  process.env.Z_DATA_DIR = root;
  const goodEntry = `uploads/${tenantUploadFolder('tenant-a')}/purchases/good.txt`;
  const goodPath = join(root, 'uploads', tenantUploadFolder('tenant-a'), 'purchases', 'good.txt');
  for (const evil of ['uploads/tenant-a/../tenant-b/evil.txt', 'uploads/tenant-b/evil.txt', '/tmp/evil.txt']) {
    await assert.rejects(
      () =>
        restoreBackupFiles(
          [
            { name: goodEntry, data: Buffer.from('x') },
            { name: evil, data: Buffer.from('x') },
          ],
          'tenant-a',
          new Set<string>(['good.txt']),
        ),
      /BACKUP_UNSAFE_ENTRY_PATH/,
      `restore entry ${evil} must refuse`,
    );
    assert.equal(existsSync(goodPath), false, 'no partial write before refusal');
  }
  const restored = await restoreBackupFiles(
    [{ name: goodEntry, data: Buffer.from('x') }],
    'tenant-a',
    new Set<string>(['good.txt']),
  );
  assert.equal(restored, 1);
  assert.equal(existsSync(goodPath), true);
}

/* 2 — SA2 Paymob captured-only */
function paymobBody(overrides: Record<string, unknown> = {}): any {
  return {
    obj: {
      amount_cents: 120000,
      created_at: '2026-12-22T00:00:00',
      currency: 'EGP',
      error_occured: false,
      has_parent_transaction: false,
      id: 555,
      integration_id: 1,
      is_3d_secure: false,
      is_auth: false,
      is_capture: false,
      is_refunded: false,
      is_standalone_payment: true,
      is_voided: false,
      order: { id: 777, merchant_order_id: 'PAYMOB-liq1' },
      owner: 1,
      pending: false,
      source_data: { pan: '1234', sub_type: 'MasterCard', type: 'card' },
      success: true,
      ...overrides,
    },
  };
}
function paymobHmac(body: any, secret: string): string {
  const o = body.obj;
  const concatenated = [
    o.amount_cents,
    o.created_at,
    o.currency,
    o.error_occured,
    o.has_parent_transaction,
    o.id,
    o.integration_id,
    o.is_3d_secure,
    o.is_auth,
    o.is_capture,
    o.is_refunded,
    o.is_standalone_payment,
    o.is_voided,
    o.order?.id,
    o.owner,
    o.pending,
    o.source_data?.pan,
    o.source_data?.sub_type,
    o.source_data?.type,
    o.success,
  ].join('');
  return crypto.createHmac('sha512', secret).update(concatenated).digest('hex');
}

async function testPaymob(): Promise<void> {
  const secret = 'liq1-paymob-secret';
  process.env.PAYMOB_HMAC_SECRET = secret;
  const gateway = new PaymobGatewayService();
  const parse = async (overrides: Record<string, unknown>) => {
    const body = paymobBody(overrides);
    return gateway.verifyAndParseWebhook({ hmac: paymobHmac(body, secret) }, body);
  };
  assert.equal((await parse({})).isSuccessful, true, 'standalone captured sale activates');
  assert.equal(
    (await parse({ is_capture: true, is_standalone_payment: false })).isSuccessful,
    true,
    'capture of a prior authorization activates',
  );
  for (const [label, overrides] of [
    ['auth hold', { is_auth: true, is_standalone_payment: false }],
    ['refunded', { is_refunded: true }],
    ['voided', { is_voided: true }],
    ['pending', { pending: true }],
    ['unclassified (no capture flag)', { is_standalone_payment: false }],
    ['failed', { success: false }],
  ] as Array<[string, Record<string, unknown>]>) {
    const result = await parse(overrides);
    assert.equal(result.isValid, true, `${label}: HMAC still valid`);
    assert.equal(result.isSuccessful, false, `${label}: must not activate a subscription`);
  }
}

/* 3 — 5-2 peer guard */
async function testPeerGuard(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  const TENANT = 't-liq1';
  try {
    await pg.exec(`
      CREATE TABLE users (id bigserial PRIMARY KEY, username text NOT NULL, phone text, password_hash text NOT NULL DEFAULT '', password_salt text NOT NULL DEFAULT '', role text NOT NULL, is_active boolean NOT NULL DEFAULT true, permissions_json text NOT NULL DEFAULT '[]', default_branch_id bigint, display_name text NOT NULL DEFAULT '', must_change_password boolean NOT NULL DEFAULT false, failed_login_count int NOT NULL DEFAULT 0, locked_until timestamptz, last_login_at timestamptz, tenant_id text NOT NULL, account_id text NOT NULL, created_at timestamptz DEFAULT NOW());
      CREATE TABLE tenants (id text PRIMARY KEY, plan_id text, status text, extra_features jsonb, activity_type text);
      CREATE TABLE plan_features (plan_id text, feature_code text);
      CREATE TABLE tenant_feature_overrides (tenant_id text, feature_code text, granted boolean, reason text);
      CREATE TABLE tenant_subscriptions (id bigserial PRIMARY KEY, tenant_id text, plan_id bigint, status text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE saas_plans (id bigint PRIMARY KEY, feature_plan_id text, code text, max_users int, max_branches int, is_active boolean DEFAULT true);
      CREATE TABLE sessions (id text PRIMARY KEY, user_id bigint, tenant_id text);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    `);
    const service = new UsersService(db as never, new TransactionHelper(), { log: async () => undefined } as never);
    (service as any).ensureUniqueUsername = async () => undefined;
    (service as any).ensureUniquePhone = async () => undefined;
    const seed = async (id: number, tenantId: string, username: string, role: string, phone: string) => {
      await (db as any)
        .insertInto('users')
        .values({
          id,
          username,
          phone,
          password_hash: 'h',
          password_salt: 's',
          role,
          is_active: true,
          permissions_json: JSON.stringify(['canManageUsers']),
          display_name: username,
          tenant_id: tenantId,
          account_id: 'a-liq1',
        })
        .execute();
    };
    await (db as any).insertInto('tenants').values({ id: TENANT, plan_id: null, status: 'active' }).execute();
    await (db as any).insertInto('tenants').values({ id: 'zs', plan_id: null, status: 'active' }).execute();
    await seed(1, TENANT, 'admin-one', 'admin', '01000000001');
    await seed(2, TENANT, 'admin-two', 'admin', '01000000002');
    await seed(3, TENANT, 'clerk', 'cashier', '01000000003');
    await seed(6, 'zs', 'platform-root', 'super_admin', '01000000006');
    await seed(7, 'zs', 'platform-admin', 'admin', '01000000007');
    await (db as any).insertInto('sessions').values({ id: 'sess-peer', user_id: 2, tenant_id: TENANT }).execute();
    await (db as any).insertInto('sessions').values({ id: 'sess-clerk', user_id: 3, tenant_id: TENANT }).execute();

    const actor = (userId: number, tenantId: string, role: string): any => ({
      userId,
      sessionId: 'sess-spec',
      username: `actor-${userId}`,
      role,
      permissions: ['canManageUsers'],
      tenantId,
      accountId: 'a-liq1',
    });
    const payload = (username: string, role: string, extra: Record<string, unknown> = {}): any => ({
      username,
      phone: '01000000002',
      role,
      name: username,
      permissions: ['canManageUsers'],
      isActive: true,
      ...extra,
    });
    const readUser = async (id: number) =>
      (db as any).selectFrom('users').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const sessionCount = async (userId: number) =>
      (
        (db as any).selectFrom('sessions').select('id').where('user_id', '=', userId).execute() as Promise<unknown[]>
      ).then((rows) => rows.length);

    const adminActor = actor(1, TENANT, 'admin');
    // Peer phone change refused; phone + session untouched.
    await assert.rejects(
      () => service.updateUser(2, payload('admin-two', 'admin', { phone: '01099998888' }), adminActor),
      /LOGIN_IDENTITY_CHANGE_TARGET_RANK_FORBIDDEN/,
    );
    assert.equal((await readUser(2)).phone, '01000000002');
    assert.equal(await sessionCount(2), 1);
    // Peer username change refused.
    await assert.rejects(
      () => service.updateUser(2, payload('admin-two-x', 'admin'), adminActor),
      /LOGIN_IDENTITY_CHANGE_TARGET_RANK_FORBIDDEN/,
    );
    // Neutral peer edit succeeds and does not kick.
    const neutral = await service.updateUser(2, payload('admin-two', 'admin', { name: 'Admin Two' }), adminActor);
    assert.equal((neutral as any).ok, true);
    assert.equal(await sessionCount(2), 1, 'neutral peer edit must not revoke peer sessions');
    // Lower-rank target: rename allowed, sessions revoked (CORE-005 kept).
    const clerkEdit = await service.updateUser(
      3,
      payload('clerk-renamed', 'cashier', { phone: '01000000003', permissions: [] }),
      adminActor,
    );
    assert.equal((clerkEdit as any).ok, true);
    assert.equal((await readUser(3)).username, 'clerk-renamed');
    assert.equal(await sessionCount(3), 0, 'lower-rank edit still revokes sessions');
    // Self login-identity change allowed.
    const selfEdit = await service.updateUser(
      1,
      payload('admin-one-new', 'admin', { phone: '01000000001' }),
      adminActor,
    );
    assert.equal((selfEdit as any).ok, true);
    assert.equal((await readUser(1)).username, 'admin-one-new');
    // Higher rank (platform super_admin) may rename an admin.
    const higher = await service.updateUser(
      7,
      payload('platform-admin-new', 'admin', { phone: '01000000007' }),
      actor(6, 'zs', 'super_admin'),
    );
    assert.equal((higher as any).ok, true);
    assert.equal((await readUser(7)).username, 'platform-admin-new');
  } finally {
    await db.destroy();
  }
}

/* 4 — F8 deploy rollback */
function testDeploy(): void {
  execFileSync('bash', ['-n', join(ROOT, 'scripts/deploy/oracle-remote.sh')]);
  const remote = read('scripts/deploy/oracle-remote.sh');
  assert.ok(!/pm2 stop[^\n]*\|\| true/.test(remote), 'no unverified pm2 stop');
  const maintenanceAt = remote.indexOf('3b-maintenance-window');
  const backupAt = remote.indexOf('zsystems-backup.sh" hourly');
  const migrateAt = remote.indexOf('npm run migration:run');
  const preflightAt = remote.indexOf('5b-preflight-health');
  const swapAt = remote.indexOf('swap_in "$TARGET_DIR/backend/dist"');
  const reloadAt = remote.indexOf('pm2 reload zsystems-backend');
  assert.ok(
    maintenanceAt > -1 &&
      maintenanceAt < backupAt &&
      backupAt < migrateAt &&
      migrateAt < preflightAt &&
      preflightAt < swapAt &&
      swapAt < reloadAt,
    'order: verified maintenance stop -> backup -> migrate -> loopback preflight -> swap -> reload',
  );
  assert.ok(
    /if ! stop_backend_verified; then[\s\S]*?aborting before backup\/migrations/.test(remote),
    'unverified stop aborts before backup/migrations',
  );
  assert.ok(
    /restore_db_to_pre_deploy\(\) \{[\s\S]*?stop_backend_verified[\s\S]*?revert_migrations_to_pre_deploy/.test(remote),
    'DB revert verifies the writer stopped first',
  );
  assert.ok(/HOST=127\.0\.0\.1 PORT="\$PREFLIGHT_PORT"/.test(remote), 'preflight binds loopback only');
  assert.ok(
    /rollback_to_previous\(\) \{[\s\S]*?stop_backend_verified[\s\S]*?swap_back[\s\S]*?restore_db_to_pre_deploy/.test(
      remote,
    ),
    'rollback stops the writer before swap-back and DB revert',
  );
  // Deploy 691: the staged build carries no node_modules, so the
  // preflight crashed on its first require. Production deps are
  // symlinked beside the staged dist (the exact live layout, and
  // outside dist so the swap never moves the link) before launch,
  // fail-closed when missing, and the link is dropped with the
  // preflight so stage cleanup can never reach the live deps.
  const linkAt = remote.indexOf('ln -s "$TARGET_DIR/backend/node_modules" "$STAGE_DIR/backend/node_modules"');
  const launchAt = remote.indexOf('node --env-file="$APP_ENV_FILE" "$STAGE_DIR/backend/dist/main.js"');
  assert.ok(
    linkAt > preflightAt && launchAt > linkAt && linkAt < swapAt,
    'preflight deps symlink must be created after the preflight stage starts and before the staged build launches',
  );
  assert.ok(
    /if \[ ! -d "\$TARGET_DIR\/backend\/node_modules" \]; then[\s\S]*?rollback_to_previous[\s\S]*?exit 1/.test(remote),
    'missing production node_modules must fail the preflight closed into rollback, never launch dep-less',
  );
  assert.ok(
    /stop_preflight\(\) \{[\s\S]*?\[ -L "\$STAGE_DIR\/backend\/node_modules" \][\s\S]*?rm -f "\$STAGE_DIR\/backend\/node_modules"/.test(
      remote,
    ),
    'stop_preflight must remove only the deps symlink, never a real node_modules directory',
  );
  // A completed rollback leaves the previous build running: the
  // exit trap must not stop and reload it a second time.
  assert.ok(
    /rollback_to_previous\(\) \{[\s\S]*?restart_backend[\s\S]*?check_health[\s\S]*?DEPLOY_ROLLBACK_DONE=1/.test(
      remote,
    ) && /DEPLOY_ROLLBACK_DONE" != "1"/.test(remote),
    'exit trap must skip its second stop/reload once rollback restarted and re-checked the previous build',
  );
}

/* 5 — POS online coupon */
async function testPosOnlineCoupon(): Promise<void> {
  const authz = new SalesAuthorizationService({} as never);
  const settings = async () => new Map<string, unknown>();
  const stockPricing = new SalesStockAndPricingHelper({
    authz,
    getTenantSettingsMap: settings,
    loadFlatAddonCosts: async () => new Map(),
  });
  const service = new ComputeTotalsAndGatesService(
    settings,
    (trx, auth, discount, pin, subtotal) =>
      stockPricing.assertDiscountChangeAllowed(trx as never, auth, discount, pin, subtotal),
    authz,
    {} as never,
  );
  const makeCtx = (discount: number, effectiveTerms: unknown): any => ({
    trx: {},
    scope: { tenantId: 't-liq1', accountId: 'a-liq1' },
    payload: {},
    normalized: {
      discount,
      items: [{ productId: 1, qty: 1, price: 100, lineDiscount: 0 }],
      loyaltyPointsRedeemed: 0,
      taxRate: 0,
      managerPin: '',
      orderType: 'takeaway',
      source: 'pos',
      serviceCharge: 0,
      deliveryFee: 0,
      tipAmount: 0,
      pricesIncludeTax: false,
      paymentType: 'cash',
      paymentChannel: 'card',
      payments: [{ paymentChannel: 'card', amount: 100 - discount }],
      expectedTotal: null,
      storeCreditUsed: 0,
    },
    auth: {
      userId: 9,
      sessionId: 's',
      username: 'cashier',
      role: 'cashier',
      permissions: [],
      tenantId: 't-liq1',
      accountId: 'a-liq1',
    },
    customer: null,
    subtotal: 100,
    preparedItems: [
      {
        productId: 1,
        lineTotal: 100,
        qty: 1,
        costPrice: 10,
        unitMultiplier: 1,
        isService: false,
        effectiveAllowedUnitPrice: 100,
      },
    ],
    productMap: new Map([[1, { min_selling_price: 0 }]]),
    exchange: null,
    moneyDigits: 2,
    // POS path: no caller-passed approvedTerms at all — only the
    // server-resolved effectiveTerms from the stored online order.
    approvedTerms: undefined,
    effectiveTerms,
    vanTripAttribution: null,
  });

  // Approved online coupon of 50 on 100 (far above the cashier cap):
  // an ordinary cashier completes it with no manager PIN.
  const approved = makeCtx(50, { approvedDiscount: 50 });
  await service.computeTotalsAndGates(approved);
  assert.equal(approved.total, 50);
  assert.equal(approved.manualHeaderDiscount, 0, 'approved coupon is not a manual discount');

  // The same discount with no approved order still hits the gate.
  await assert.rejects(() => service.computeTotalsAndGates(makeCtx(50, undefined)));
  // Excess over the approved coupon still hits the gate.
  await assert.rejects(() => service.computeTotalsAndGates(makeCtx(60, { approvedDiscount: 50 })));
}

/* 6 — S1 modifier 0-price */
function testModifier(): void {
  const truth: ModifierPriceTruth = {
    options: new Map([[11, { price: 0, groupId: 1 }]]),
    products: new Map([
      [100, 60],
      [101, 0],
    ]),
    addons: new Map(),
  };
  const bare = rewriteModifierPrices(
    [{ productId: 1, modifiers: [{ productId: 100, name: 'Cheese', qty: 1, price: 0 }] }],
    truth,
  );
  assert.equal(bare[0].modifiers![0].price, 60, 'client 0-price bare mod re-priced from DB retail');
  const bareNoPrice = rewriteModifierPrices(
    [{ productId: 1, modifiers: [{ productId: 100, name: 'Cheese', qty: 1, price: undefined }] }],
    truth,
  );
  assert.equal(bareNoPrice[0].modifiers![0].price, 60, 'undefined client price derives from DB');
  assert.throws(
    () =>
      rewriteModifierPrices(
        [{ productId: 1, modifiers: [{ productId: 101, name: 'Free?', qty: 1, price: 0 }] }],
        truth,
      ),
    (e: any) => e.code === 'RESTAURANT_MODIFIER_PRICE_UNVERIFIED',
    'unpriced product modifier rejects instead of consuming stock free',
  );
  // A configured free option stays free (merchant decision in DB).
  const configuredFree = rewriteModifierPrices(
    [{ productId: 1, modifiers: [{ optionId: 11, name: 'Sauce', qty: 1, price: 5 }] }],
    truth,
  );
  assert.equal(configuredFree[0].modifiers![0].price, 0);
  // Frozen online approved price still wins (order-time agreement).
  const frozen = rewriteModifierPrices(
    [{ productId: 1, modifiers: [{ productId: 100, name: 'Cheese', qty: 1, price: 0 }] }],
    truth,
    { 'product:100': 0 },
  );
  assert.equal(frozen[0].modifiers![0].price, 0);
}

/* 7 — S4 unit price key */
async function testUnitPriceKey(): Promise<void> {
  assert.equal(approvedUnitPriceKey(7, 1), '7:1');
  assert.equal(approvedUnitPriceKey(7, 12), '7:12');
  assert.notEqual(approvedUnitPriceKey(7, 1), approvedUnitPriceKey(7, 12));

  const order = {
    id: 41,
    status: 'processing',
    sale_id: null,
    discount_amount: 0,
    items_json: JSON.stringify([{ productId: 7, quantity: 12, unitPrice: 10 }]),
  };
  const service = Object.create(SalesWriteService.prototype) as any;
  const builder: any = new Proxy(function () {} as any, {
    get(_t, prop: string) {
      if (prop === 'executeTakeFirst') return async () => order;
      if (prop === 'catch') return () => builder;
      if (prop === 'then') return undefined;
      return () => builder;
    },
    apply: () => builder,
  });
  service.db = { selectFrom: () => builder };
  const terms = await service.resolveOnlineOrderTerms(41, 'acme');
  assert.deepEqual(terms.approvedUnitPrices, { '7:1': 10 }, 'piece approval keyed to the piece unit');
  assert.equal(
    terms.approvedUnitPrices[approvedUnitPriceKey(7, 12)],
    undefined,
    'a carton line finds no approval at the piece price',
  );

  // The prepare-items lookup and every builder use the unit key.
  const prepare = read('backend/src/modules/sales/services/create-sale/prepare-sale-items.ts');
  assert.ok(
    prepare.includes('approvedUnitPrices?.[approvedUnitPriceKey(item.productId, item.unitMultiplier)]'),
    'prepare-items looks up product AND verified unit',
  );
  for (const rel of [
    'backend/src/modules/storefront/services/storefront-order-convert.service.ts',
    'backend/src/modules/delivery-reps/services/van-pre-sales/convert-pre-sales-order.ts',
    'backend/src/modules/delivery-reps/services/van-pre-sales/deliver-pre-sales-order.ts',
  ]) {
    const src = read(rel);
    assert.ok(
      !/approvedUnitPrices\[pid\]|approvedUnitPrices\[line\.productId\]/.test(src),
      `${rel}: no product-only key`,
    );
    assert.ok(
      /approvedUnitPrices\[`?\$\{(pid|line\.productId)\}:/.test(src) || src.includes('unitKey'),
      `${rel}: unit key`,
    );
  }
}

async function main(): Promise<void> {
  await testZipSlip();
  await testPaymob();
  await testPeerGuard();
  testDeploy();
  await testPosOnlineCoupon();
  testModifier();
  await testUnitPriceKey();
  console.log('liquidation-prompt1-security-pos.spec: all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
