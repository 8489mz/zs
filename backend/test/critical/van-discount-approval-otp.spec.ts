import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { up as migration0399 } from '../../src/database/migrations/2040000000399_van_discount_approval_otps';
import { requestValidationPipe } from '../../src/common/pipes/request-validation.pipe';
import { CreateDiscountApprovalOtpDto } from '../../src/modules/delivery-reps/dto/van-discount-otp.dto';
import {
  VanDiscountApprovalOtpService,
  verifyActiveDiscountOtp,
} from '../../src/modules/delivery-reps/services/van-discount-approval-otp.service';
import { VanTripPinGatesService } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/pin-gates.service';
import { VanSmartDiscountGate } from '../../src/modules/delivery-reps/services/van-field-sales/van-smart-discount-gate.helper';
import { VanDiscountOtpController } from '../../src/modules/delivery-reps/controllers/van-discount-otp.controller';
import { REQUIRED_FEATURE_KEY } from '../../src/core/auth/decorators/feature.decorator';
import { REQUIRED_PERMISSIONS_KEY } from '../../src/core/auth/decorators/permissions.decorator';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const SUPERVISOR_AUTH = {
  userId: 100,
  sessionId: 'sess-sup',
  username: 'supervisor_ali',
  role: 'admin',
  permissions: ['deliveryRepsAdmin'],
  tenantId: 't-otp',
  accountId: 'acc-otp',
} as unknown as AuthContext;

const REP_SELF_AUTH = {
  userId: 200,
  sessionId: 'sess-rep',
  username: '01099998888',
  role: 'admin',
  permissions: ['deliveryRepsAdmin'],
  tenantId: 't-otp',
  accountId: 'acc-otp',
} as unknown as AuthContext;

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const auditLogs: Array<{ action: string; details: string }> = [];
  const suspicionEvents: Array<{ eventCode: string; repId?: number | null }> = [];

  try {
    await pg.exec(`
      CREATE TABLE users (
        id bigint PRIMARY KEY,
        tenant_id text NOT NULL,
        account_id text,
        username text NOT NULL,
        display_name text,
        phone text,
        role text NOT NULL,
        password_hash text,
        password_salt text,
        is_active boolean DEFAULT true
      );
      CREATE TABLE settings (
        tenant_id text NOT NULL,
        key text NOT NULL,
        value text
      );
      CREATE TABLE delivery_representatives (
        id bigint PRIMARY KEY,
        tenant_id text NOT NULL,
        name text NOT NULL,
        phone text
      );
      CREATE TABLE customers (
        id bigint PRIMARY KEY,
        tenant_id text NOT NULL,
        name text NOT NULL
      );
      CREATE TABLE sales (
        id bigint PRIMARY KEY,
        tenant_id text NOT NULL,
        doc_no text,
        customer_id bigint,
        customer_name text,
        payment_type text,
        subtotal numeric,
        discount numeric,
        system_cash_discount_amount numeric,
        total numeric,
        created_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE sale_items (
        id bigint PRIMARY KEY,
        tenant_id text NOT NULL,
        sale_id bigint NOT NULL,
        product_name text,
        qty numeric,
        unit_name text,
        unit_price numeric,
        line_total numeric,
        line_discount numeric,
        allocated_discount numeric,
        net_line_total numeric,
        cost_price numeric,
        is_bonus boolean DEFAULT false
      );
      INSERT INTO users (id, tenant_id, account_id, username, display_name, phone, role, is_active) VALUES
        (100, 't-otp', 'acc-otp', 'supervisor_ali', 'علي المشرف', '01011112222', 'admin', true),
        (200, 't-otp', 'acc-otp', '01099998888', 'محمود المندوب', '01099998888', 'admin', true);
      INSERT INTO delivery_representatives (id, tenant_id, name, phone) VALUES
        (10, 't-otp', 'محمود', '01099998888'),
        (20, 't-otp', 'بيتر', '01077776666');
      INSERT INTO customers (id, tenant_id, name) VALUES
        (50, 't-otp', 'ماركت النيل');
      INSERT INTO sales (id, tenant_id, doc_no, customer_id, customer_name, payment_type, subtotal, discount, system_cash_discount_amount, total) VALUES
        (903, 't-otp', 'VAN-261230-0009', 50, NULL, 'cash', 1000, 150, 20, 850);
      INSERT INTO sale_items (id, tenant_id, sale_id, product_name, qty, unit_name, unit_price, line_total, line_discount, allocated_discount, net_line_total, cost_price, is_bonus) VALUES
        (1, 't-otp', 903, 'زيت عباد الشمس 1 لتر', 5, 'زجاجة', 100, 420, 80, 10, 410, 85, false),
        (2, 't-otp', 903, 'سكر أبيض 1 كجم', 10, 'كيس', 50, 450, 50, 10, 440, 40, false);
    `);

    await migration0399(db as never);

    const fakeAudit = {
      logWithExecutor: async (_exec: unknown, action: string, details: string) => {
        auditLogs.push({ action, details });
      },
    };
    const fakeRadar = {
      recordSuspicionEvent: async (evt: { eventCode: string; repId?: number | null }) => {
        suspicionEvents.push(evt);
      },
    };

    const otpService = new VanDiscountApprovalOtpService(db, fakeAudit as never);
    const pinGates = new VanTripPinGatesService(db, fakeRadar as never);

    // 1) Controller metadata: feature + supervisor-only permission gate
    assert.equal(Reflect.getMetadata(REQUIRED_FEATURE_KEY, VanDiscountOtpController), 'deliveryReps');
    assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, VanDiscountOtpController), ['deliveryRepsAdmin']);

    // 2) DTO validation: valid payload passes, out-of-range ttl and unknown keys rejected
    const dtoOk = (await requestValidationPipe.transform(
      { repId: 10, ttlMinutes: 20, reason: 'عميل جملة' },
      { type: 'body', metatype: CreateDiscountApprovalOtpDto },
    )) as CreateDiscountApprovalOtpDto;
    assert.equal(dtoOk.repId, 10);
    assert.equal(dtoOk.ttlMinutes, 20);
    await assert.rejects(
      () =>
        requestValidationPipe.transform({ ttlMinutes: 90 }, { type: 'body', metatype: CreateDiscountApprovalOtpDto }),
      (err: unknown) => err instanceof BadRequestException,
      'ttlMinutes > 60 must be rejected',
    );
    await assert.rejects(
      () =>
        requestValidationPipe.transform(
          { ttlMinutes: 15, extra: 'nope' },
          { type: 'body', metatype: CreateDiscountApprovalOtpDto },
        ),
      (err: unknown) => err instanceof BadRequestException,
      'extra fields must be rejected',
    );

    // 3) Generate rep-bound OTP -> 6 digits, stored ONLY as bcrypt hash, never plaintext in DB or audit
    const gen1 = await otpService.generateOtp(SUPERVISOR_AUTH, { repId: 10, ttlMinutes: 15, reason: 'خصم جملة خاص' });
    assert.equal(gen1.ok, true);
    assert.match(gen1.otp.code, /^\d{6}$/);
    assert.equal(gen1.otp.codeHint, gen1.otp.code.slice(-2));
    assert.equal(gen1.otp.repId, 10);
    assert.equal(gen1.otp.repName, 'محمود');
    assert.equal(gen1.otp.createdByName, 'علي المشرف');

    const rawRow = await db
      .selectFrom('van_discount_approval_otps')
      .selectAll()
      .where('id', '=', gen1.otp.id)
      .executeTakeFirstOrThrow();
    assert.ok(String(rawRow.code_hash).startsWith('$2'), 'OTP must be hashed with bcrypt');
    assert.notEqual(rawRow.code_hash, gen1.otp.code, 'Plaintext OTP must never be stored');
    assert.ok(
      auditLogs.every((a) => !a.details.includes(gen1.otp.code)),
      'Audit log must never contain plaintext OTP',
    );

    // 4) Rep binding: wrong rep (#20) cannot match rep #10's OTP
    const wrongRepMatch = await verifyActiveDiscountOtp(db, {
      tenantId: 't-otp',
      codeInput: gen1.otp.code,
      repId: 20,
    });
    assert.equal(wrongRepMatch, null, 'Rep #20 must not match an OTP bound to Rep #10');

    // 5) Bound rep (#10) verifies cleanly with supervisor attribution
    const verified = await pinGates.verifySupervisorPin('t-otp', gen1.otp.code, 10, db, 'acc-otp');
    assert.equal(verified.approved, true);
    assert.equal(verified.approvalMode, 'otp');
    assert.equal(verified.supervisorId, 100);
    assert.equal(verified.supervisorName, 'علي المشرف');
    assert.equal(verified.otpId, gen1.otp.id);

    // 6) In-limit sale (discountGate.used === false) must NOT consume the OTP
    const unusedGate = await VanSmartDiscountGate.resolve(
      pinGates.verifySupervisorPin.bind(pinGates),
      't-otp',
      gen1.otp.code,
      10,
      'acc-otp',
    );
    assert.equal(unusedGate.used, false);
    await unusedGate.consumeOtpIfUsed(db, { tenantId: 't-otp', saleId: 901, docNo: 'VAN-IN-LIMIT', repId: 10 });
    const stillActive = await verifyActiveDiscountOtp(db, { tenantId: 't-otp', codeInput: gen1.otp.code, repId: 10 });
    assert.ok(stillActive, 'In-limit sale must leave OTP active');

    // 7) Rolled-back transaction must NOT burn the OTP
    const rollbackGate = await VanSmartDiscountGate.resolve(
      pinGates.verifySupervisorPin.bind(pinGates),
      't-otp',
      gen1.otp.code,
      10,
      'acc-otp',
    );
    assert.equal(rollbackGate.approved(), true);
    await assert.rejects(
      db.transaction().execute(async (trx) => {
        await rollbackGate.consumeOtpIfUsed(trx, { tenantId: 't-otp', saleId: 902, docNo: 'VAN-FAIL', repId: 10 });
        throw new Error('simulated stock error');
      }),
      /simulated stock error/,
    );
    const afterRollback = await verifyActiveDiscountOtp(db, { tenantId: 't-otp', codeInput: gen1.otp.code, repId: 10 });
    assert.ok(afterRollback, 'Failed/rolled-back sale must leave OTP active');

    // 8) Above-cap sale commits -> atomically consumes OTP; second use fails
    const liveGate = await VanSmartDiscountGate.resolve(
      pinGates.verifySupervisorPin.bind(pinGates),
      't-otp',
      gen1.otp.code,
      10,
      'acc-otp',
    );
    const raceGate = await VanSmartDiscountGate.resolve(
      pinGates.verifySupervisorPin.bind(pinGates),
      't-otp',
      gen1.otp.code,
      10,
      'acc-otp',
    );
    assert.equal(liveGate.approved(), true);
    assert.equal(raceGate.approved(), true);
    await db.transaction().execute(async (trx) => {
      await liveGate.consumeOtpIfUsed(trx, { tenantId: 't-otp', saleId: 903, docNo: 'VAN-261230-0009', repId: 10 });
    });
    // Concurrent/second consumption on the same pre-verified gate MUST abort with DISCOUNT_OTP_ALREADY_USED
    await assert.rejects(
      db.transaction().execute(async (trx) => {
        await raceGate.consumeOtpIfUsed(trx, { tenantId: 't-otp', saleId: 904, docNo: 'VAN-261230-0010', repId: 10 });
      }),
      (err: { code?: string; statusCode?: number }) =>
        err?.code === 'DISCOUNT_OTP_ALREADY_USED' && err?.statusCode === 403,
      'Second consumption of the same OTP must be rejected',
    );
    // Subsequent verify returns null (no longer active)
    assert.equal(
      await verifyActiveDiscountOtp(db, { tenantId: 't-otp', codeInput: gen1.otp.code, repId: 10 }),
      null,
      'Consumed OTP must never verify again',
    );
    // Revoking an already-consumed OTP rejects with 409
    await assert.rejects(
      otpService.revokeOtp(SUPERVISOR_AUTH, gen1.otp.id),
      (err: { code?: string; statusCode?: number }) =>
        err?.code === 'DISCOUNT_OTP_ALREADY_CONSUMED' && err?.statusCode === 409,
    );

    // 9) Maker-checker: rep generating an OTP for himself is blocked with MAKER_CHECKER_SELF_APPROVAL
    const selfOtp = await otpService.generateOtp(REP_SELF_AUTH, { repId: 10, ttlMinutes: 15 });
    await assert.rejects(
      pinGates.verifySupervisorPin('t-otp', selfOtp.otp.code, 10, db, 'acc-otp'),
      (err: { code?: string; statusCode?: number }) =>
        err?.code === 'MAKER_CHECKER_SELF_APPROVAL' && err?.statusCode === 403,
      'Rep must not self-approve with an OTP generated by their own account',
    );
    assert.ok(
      suspicionEvents.some((e) => e.eventCode === 'VAN_SUSPICION_SELF_APPROVAL'),
      'Self-approval OTP attempt must log a fraud radar event',
    );

    // 10) Revoke active OTP -> immediately unusable
    const genRevoke = await otpService.generateOtp(SUPERVISOR_AUTH, { ttlMinutes: 15 });
    const revRes = await otpService.revokeOtp(SUPERVISOR_AUTH, genRevoke.otp.id);
    assert.equal(revRes.revoked, true);
    assert.equal(revRes.alreadyRevoked, false);
    assert.equal(
      await verifyActiveDiscountOtp(db, { tenantId: 't-otp', codeInput: genRevoke.otp.code, repId: 20 }),
      null,
      'Revoked OTP must not verify',
    );

    // 11) Expired OTP -> unusable and listed as expired
    const pastNow = new Date(Date.now() - 60 * 60 * 1000);
    const genExpired = await otpService.generateOtp(SUPERVISOR_AUTH, { ttlMinutes: 5 }, { now: pastNow });
    assert.equal(
      await verifyActiveDiscountOtp(db, { tenantId: 't-otp', codeInput: genExpired.otp.code, repId: 20 }),
      null,
      'Expired OTP must not verify',
    );

    // 12) listOtps returns accurate statuses, sale/item discount breakdown, filters, search, pagination, and never leaks code_hash or plaintext
    const listed = await otpService.listOtps(SUPERVISOR_AUTH, 20);
    assert.equal(listed.ok, true);
    assert.equal(listed.total, 4);
    assert.equal(listed.activeCount, 1);
    assert.equal(listed.hasMore, false);
    const byId = new Map(listed.items.map((i) => [i.id, i]));
    const consumedItem = byId.get(gen1.otp.id);
    assert.equal(consumedItem?.status, 'consumed');
    assert.equal(consumedItem?.consumedDocNo, 'VAN-261230-0009');
    assert.ok(consumedItem?.saleDetails, 'Consumed OTP must include enriched saleDetails');
    assert.equal(consumedItem?.saleDetails?.customerName, 'ماركت النيل');
    assert.equal(consumedItem?.saleDetails?.subtotal, 1000);
    assert.equal(consumedItem?.saleDetails?.totalDiscount, 150);
    assert.equal(consumedItem?.saleDetails?.systemCashDiscount, 20);
    assert.equal(consumedItem?.saleDetails?.repDiscount, 130);
    assert.equal(consumedItem?.saleDetails?.repDiscountPercent, 13);
    assert.equal(consumedItem?.saleDetails?.discountPercent, 15);
    assert.equal(consumedItem?.saleDetails?.total, 850);
    assert.equal(consumedItem?.saleDetails?.hasBelowCostItem, true);
    assert.equal(consumedItem?.saleDetails?.items.length, 2);
    assert.equal(consumedItem?.saleDetails?.items[0].productName, 'زيت عباد الشمس 1 لتر');
    assert.equal(consumedItem?.saleDetails?.items[0].discountPercent, 18);
    assert.equal(consumedItem?.saleDetails?.items[0].belowCost, true);
    assert.equal(consumedItem?.saleDetails?.items[1].belowCost, false);
    assert.equal(byId.get(selfOtp.otp.id)?.status, 'active');
    assert.equal(byId.get(selfOtp.otp.id)?.saleDetails, null);
    assert.equal(byId.get(genRevoke.otp.id)?.status, 'revoked');
    assert.equal(byId.get(genExpired.otp.id)?.status, 'expired');
    for (const item of listed.items) {
      const record = item as unknown as Record<string, unknown>;
      assert.equal(record.codeHash, undefined);
      assert.equal(record.code, undefined);
    }

    // 13) Status filter, customer search, and offset pagination work accurately on permanent history
    const consumedOnly = await otpService.listOtps(SUPERVISOR_AUTH, { status: 'consumed' });
    assert.equal(consumedOnly.items.length, 1);
    assert.equal(consumedOnly.total, 1);
    assert.equal(consumedOnly.activeCount, 1);

    const searchByCustomer = await otpService.listOtps(SUPERVISOR_AUTH, { search: 'النيل' });
    assert.equal(searchByCustomer.items.length, 1);
    assert.equal(searchByCustomer.items[0].id, gen1.otp.id);

    const paged1 = await otpService.listOtps(SUPERVISOR_AUTH, { limit: 2, offset: 0 });
    assert.equal(paged1.items.length, 2);
    assert.equal(paged1.total, 4);
    assert.equal(paged1.hasMore, true);
    const paged2 = await otpService.listOtps(SUPERVISOR_AUTH, { limit: 2, offset: 2 });
    assert.equal(paged2.items.length, 2);
    assert.equal(paged2.hasMore, false);

    console.log('van-discount-approval-otp: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
