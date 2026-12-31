import { randomInt } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Kysely, sql, type Transaction } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { createPasswordRecord, verifyPassword } from '../../../core/auth/utils/password-hasher';
import { AUDIT_EVENT_CODES, AuditService } from '../../../core/audit/audit.service';
import { AppError } from '../../../common/errors/app-error';
import type { CreateDiscountApprovalOtpDto } from '../dto/van-discount-otp.dto';
import { loadConsumedOtpSaleDetailsMap, type DiscountOtpSaleDetails } from './van-discount-otp-sale-details.helper';

export type { DiscountOtpSaleDetails, DiscountOtpSaleItemDetail } from './van-discount-otp-sale-details.helper';

export const DISCOUNT_OTP_DEFAULT_TTL_MINUTES = 15;
export const DISCOUNT_OTP_MIN_TTL_MINUTES = 5;
export const DISCOUNT_OTP_MAX_TTL_MINUTES = 60;
export const DISCOUNT_OTP_MAX_ACTIVE_PER_TENANT = 25;

type DbExecutor = Kysely<Database> | Transaction<Database>;

export interface DiscountOtpVerifyMatch {
  otpId: number;
  supervisorId: number;
  supervisorName: string;
  selfApproval: boolean;
}

export interface DiscountOtpListItem {
  id: number;
  codeHint: string;
  scope: string;
  repId: number | null;
  repName: string | null;
  reason: string | null;
  createdByUserId: number;
  createdByName: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedSaleId: number | null;
  consumedDocNo: string | null;
  consumedRepId: number | null;
  consumedRepName: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: 'active' | 'consumed' | 'revoked' | 'expired';
  saleDetails: DiscountOtpSaleDetails | null;
}

export interface ListDiscountOtpsOptions {
  limit?: number;
  offset?: number;
  status?: 'all' | 'active' | 'consumed' | 'revoked' | 'expired';
  search?: string;
  now?: Date;
}

export function deriveDiscountOtpStatus(
  row: { consumed_at?: Date | string | null; revoked_at?: Date | string | null; expires_at: Date | string },
  now: Date = new Date(),
): 'active' | 'consumed' | 'revoked' | 'expired' {
  if (row.consumed_at) return 'consumed';
  if (row.revoked_at) return 'revoked';
  const exp = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  if (Number.isNaN(exp.getTime()) || exp.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

/**
 * Verifies a 6-digit one-time discount approval code against active,
 * unconsumed, non-expired OTP rows for this tenant (and optional rep).
 * Returns null if the input is not a 6-digit code, no active OTP matches,
 * or the table is unavailable in a minimal test fixture.
 */
export async function verifyActiveDiscountOtp(
  dbConn: DbExecutor,
  params: {
    tenantId: string;
    codeInput: string;
    repId?: number | null;
    repUserId?: number | null;
    now?: Date;
  },
): Promise<DiscountOtpVerifyMatch | null> {
  const cleanCode = String(params.codeInput || '').trim();
  if (!/^\d{6}$/.test(cleanCode)) return null;
  const now = params.now ?? new Date();
  let rows: Array<{
    id: number;
    code_hash: string;
    rep_id?: number | null;
    created_by_user_id: number;
    created_by_name: string;
    expires_at: Date;
  }>;
  try {
    let query = dbConn
      .selectFrom('van_discount_approval_otps')
      .select(['id', 'code_hash', 'rep_id', 'created_by_user_id', 'created_by_name', 'expires_at'])
      .where('tenant_id', '=', params.tenantId)
      .where('scope', '=', 'van_discount')
      .where('consumed_at', 'is', null)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .orderBy('id', 'desc')
      .limit(DISCOUNT_OTP_MAX_ACTIVE_PER_TENANT);
    if (params.repId && Number(params.repId) > 0) {
      const repIdNum = Number(params.repId);
      query = query.where((eb) => eb.or([eb('rep_id', 'is', null), eb('rep_id', '=', repIdNum)]));
    }
    rows = await query.execute();
  } catch {
    return null;
  }

  for (const row of rows || []) {
    const hash = String(row.code_hash || '');
    if (!hash) continue;
    const check = await verifyPassword(cleanCode, hash, '');
    if (!check.valid) continue;
    const supervisorId = Number(row.created_by_user_id);
    const selfApproval = Boolean(params.repUserId && supervisorId === Number(params.repUserId));
    return {
      otpId: Number(row.id),
      supervisorId,
      supervisorName: String(row.created_by_name || 'مشرف معتمد'),
      selfApproval,
    };
  }
  return null;
}

/**
 * Atomically consumes an approved one-time discount OTP inside the
 * committing field-sale transaction. If two parallel requests race on
 * the same code (or the code was revoked/expired mid-flight), the
 * conditional UPDATE returns 0 rows and aborts the transaction cleanly.
 */
export async function consumeDiscountOtpAtomic(
  trx: DbExecutor,
  params: {
    tenantId: string;
    otpId: number;
    saleId: number;
    docNo: string;
    repId: number;
    now?: Date;
  },
): Promise<void> {
  const now = params.now ?? new Date();
  const updated = await trx
    .updateTable('van_discount_approval_otps')
    .set({
      consumed_at: now,
      consumed_sale_id: params.saleId,
      consumed_doc_no: params.docNo,
      consumed_rep_id: params.repId,
    })
    .where('id', '=', params.otpId)
    .where('tenant_id', '=', params.tenantId)
    .where('consumed_at', 'is', null)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', now)
    .returning(['id'])
    .executeTakeFirst();

  if (!updated?.id) {
    throw new AppError(
      'كود موافقة الخصم (OTP) تم استخدامه بالفعل أو انتهت صلاحيته — يرجى طلب كود جديد من المشرف',
      'DISCOUNT_OTP_ALREADY_USED',
      403,
    );
  }
}

@Injectable()
export class VanDiscountApprovalOtpService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    @Optional() private readonly audit?: AuditService,
  ) {}

  async generateOtp(auth: AuthContext, dto: CreateDiscountApprovalOtpDto, options?: { now?: Date }) {
    const scope = requireTenantScope(auth);
    const now = options?.now ?? new Date();
    const rawTtl = Number(dto.ttlMinutes ?? DISCOUNT_OTP_DEFAULT_TTL_MINUTES);
    const ttlMinutes = Number.isFinite(rawTtl)
      ? Math.max(DISCOUNT_OTP_MIN_TTL_MINUTES, Math.min(DISCOUNT_OTP_MAX_TTL_MINUTES, Math.round(rawTtl)))
      : DISCOUNT_OTP_DEFAULT_TTL_MINUTES;
    const reason =
      String(dto.reason || '')
        .trim()
        .slice(0, 200) || null;

    let repId: number | null = null;
    let repName: string | null = null;
    if (dto.repId !== undefined && dto.repId !== null) {
      const repRow = await this.db
        .selectFrom('delivery_representatives')
        .select(['id', 'name'])
        .where('id', '=', Number(dto.repId))
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();
      if (!repRow) {
        throw new AppError('المندوب المحدد غير موجود ضمن هذه المنشأة', 'REP_NOT_FOUND', 404);
      }
      repId = Number(repRow.id);
      repName = String(repRow.name || '');
    }

    const activeCountRow = await this.db
      .selectFrom('van_discount_approval_otps')
      .select(sql<number>`count(*)::int`.as('cnt'))
      .where('tenant_id', '=', scope.tenantId)
      .where('consumed_at', 'is', null)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst();
    if (Number(activeCountRow?.cnt || 0) >= DISCOUNT_OTP_MAX_ACTIVE_PER_TENANT) {
      throw new AppError(
        'يوجد عدد كبير من أكواد الموافقة النشطة حالياً؛ يرجى إلغاء الأكواد غير المستخدمة أولاً',
        'TOO_MANY_ACTIVE_OTPS',
        429,
      );
    }

    let creatorDisplayName = String(auth.username || 'المشرف');
    try {
      const userRow = await this.db
        .selectFrom('users')
        .select([sql<string>`coalesce(display_name, username)`.as('name')])
        .where('id', '=', Number(auth.userId))
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();
      if (userRow?.name) creatorDisplayName = String(userRow.name);
    } catch {
      // Best-effort lookup; falls back to auth.username.
    }

    const plainCode = String(randomInt(100000, 1000000));
    const codeHint = plainCode.slice(-2);
    const { hash: codeHash } = await createPasswordRecord(plainCode);
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);

    const inserted = await this.db
      .insertInto('van_discount_approval_otps')
      .values({
        tenant_id: scope.tenantId,
        account_id: scope.accountId || null,
        scope: 'van_discount',
        code_hash: codeHash,
        code_hint: codeHint,
        rep_id: repId,
        reason,
        created_by_user_id: Number(auth.userId),
        created_by_name: creatorDisplayName,
        expires_at: expiresAt,
      })
      .returning(['id', 'expires_at', 'created_at'])
      .executeTakeFirstOrThrow();

    if (this.audit && typeof this.audit.logWithExecutor === 'function') {
      await this.audit
        .logWithExecutor(
          this.db,
          'توليد كود موافقة خصم لمرة واحدة (OTP)',
          `أصدر المشرف ${creatorDisplayName} (#${auth.userId}) كود موافقة خصم لمرة واحدة ينتهي بـ **${codeHint} صالح لمدة ${ttlMinutes} دقيقة${repName ? ` للمندوب ${repName} (#${repId})` : ' (لأي مندوب)'}${reason ? ` — السبب: ${reason}` : ''}`,
          auth,
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_SALE },
        )
        .catch(() => undefined);
    }

    return {
      ok: true as const,
      otp: {
        id: Number(inserted.id),
        code: plainCode,
        codeHint,
        repId,
        repName,
        reason,
        ttlMinutes,
        expiresAt: expiresAt.toISOString(),
        createdByName: creatorDisplayName,
      },
    };
  }

  async listOtps(
    auth: AuthContext,
    limitOrOptions: number | ListDiscountOtpsOptions = 30,
    legacyOptions?: { now?: Date },
  ) {
    const scope = requireTenantScope(auth);
    const opts: ListDiscountOtpsOptions =
      typeof limitOrOptions === 'number' ? { limit: limitOrOptions, now: legacyOptions?.now } : limitOrOptions || {};
    const safeLimit = Math.max(1, Math.min(100, Number(opts.limit) || 30));
    const safeOffset = Math.max(0, Math.floor(Number(opts.offset) || 0));
    const statusFilter =
      opts.status === 'active' || opts.status === 'consumed' || opts.status === 'revoked' || opts.status === 'expired'
        ? opts.status
        : 'all';
    const rawSearch = String(opts.search || '').trim();
    const searchPattern = rawSearch ? `%${rawSearch}%` : null;
    const now = opts.now ?? legacyOptions?.now ?? new Date();

    const applyFilters = <Q extends ReturnType<typeof this.buildListBaseQuery>>(query: Q): Q => {
      let filtered = query;
      if (statusFilter === 'active') {
        filtered = filtered
          .where('o.consumed_at', 'is', null)
          .where('o.revoked_at', 'is', null)
          .where('o.expires_at', '>', now) as Q;
      } else if (statusFilter === 'consumed') {
        filtered = filtered.where('o.consumed_at', 'is not', null) as Q;
      } else if (statusFilter === 'revoked') {
        filtered = filtered.where('o.consumed_at', 'is', null).where('o.revoked_at', 'is not', null) as Q;
      } else if (statusFilter === 'expired') {
        filtered = filtered
          .where('o.consumed_at', 'is', null)
          .where('o.revoked_at', 'is', null)
          .where('o.expires_at', '<=', now) as Q;
      }

      if (searchPattern) {
        filtered = filtered.where((eb) =>
          eb.or([
            sql<boolean>`coalesce(o.consumed_doc_no, '') ilike ${searchPattern}`,
            sql<boolean>`coalesce(o.reason, '') ilike ${searchPattern}`,
            sql<boolean>`coalesce(o.code_hint, '') ilike ${searchPattern}`,
            sql<boolean>`coalesce(o.created_by_name, '') ilike ${searchPattern}`,
            sql<boolean>`coalesce(br.name, '') ilike ${searchPattern}`,
            sql<boolean>`coalesce(cr.name, '') ilike ${searchPattern}`,
            sql<boolean>`exists (
              select 1 from sales s
              left join customers c on c.id = s.customer_id and c.tenant_id = s.tenant_id
              where s.id = o.consumed_sale_id
                and s.tenant_id = o.tenant_id
                and (
                  coalesce(s.customer_name, '') ilike ${searchPattern}
                  or coalesce(c.name, '') ilike ${searchPattern}
                )
            )`,
          ]),
        ) as Q;
      }
      return filtered;
    };

    const [rows, totalRow, activeCountRow] = await Promise.all([
      applyFilters(this.buildListBaseQuery(scope.tenantId))
        .select([
          'o.id',
          'o.code_hint as codeHint',
          'o.scope',
          'o.rep_id as repId',
          'br.name as repName',
          'o.reason',
          'o.created_by_user_id as createdByUserId',
          'o.created_by_name as createdByName',
          'o.expires_at as expiresAt',
          'o.consumed_at as consumedAt',
          'o.consumed_sale_id as consumedSaleId',
          'o.consumed_doc_no as consumedDocNo',
          'o.consumed_rep_id as consumedRepId',
          'cr.name as consumedRepName',
          'o.revoked_at as revokedAt',
          'o.created_at as createdAt',
        ])
        .orderBy('o.id', 'desc')
        .limit(safeLimit)
        .offset(safeOffset)
        .execute(),
      applyFilters(this.buildListBaseQuery(scope.tenantId))
        .select(sql<number>`count(*)::int`.as('cnt'))
        .executeTakeFirst(),
      this.db
        .selectFrom('van_discount_approval_otps')
        .select(sql<number>`count(*)::int`.as('cnt'))
        .where('tenant_id', '=', scope.tenantId)
        .where('consumed_at', 'is', null)
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', now)
        .executeTakeFirst(),
    ]);

    const consumedSaleIds = (rows || [])
      .map((r) => (r.consumedSaleId != null ? Number(r.consumedSaleId) : 0))
      .filter((id) => id > 0);
    const saleDetailsMap = await loadConsumedOtpSaleDetailsMap(this.db, scope.tenantId, consumedSaleIds);

    const items: DiscountOtpListItem[] = (rows || []).map((r) => {
      const consumedSaleId = r.consumedSaleId != null ? Number(r.consumedSaleId) : null;
      return {
        id: Number(r.id),
        codeHint: String(r.codeHint || ''),
        scope: String(r.scope || 'van_discount'),
        repId: r.repId != null ? Number(r.repId) : null,
        repName: r.repName ? String(r.repName) : null,
        reason: r.reason ? String(r.reason) : null,
        createdByUserId: Number(r.createdByUserId),
        createdByName: String(r.createdByName || ''),
        expiresAt: r.expiresAt instanceof Date ? r.expiresAt.toISOString() : String(r.expiresAt),
        consumedAt: r.consumedAt
          ? r.consumedAt instanceof Date
            ? r.consumedAt.toISOString()
            : String(r.consumedAt)
          : null,
        consumedSaleId,
        consumedDocNo: r.consumedDocNo ? String(r.consumedDocNo) : null,
        consumedRepId: r.consumedRepId != null ? Number(r.consumedRepId) : null,
        consumedRepName: r.consumedRepName ? String(r.consumedRepName) : null,
        revokedAt: r.revokedAt ? (r.revokedAt instanceof Date ? r.revokedAt.toISOString() : String(r.revokedAt)) : null,
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        status: deriveDiscountOtpStatus(
          { consumed_at: r.consumedAt, revoked_at: r.revokedAt, expires_at: r.expiresAt },
          now,
        ),
        saleDetails: consumedSaleId != null ? (saleDetailsMap.get(consumedSaleId) ?? null) : null,
      };
    });

    const total = Number(totalRow?.cnt ?? items.length);
    const activeCount = Number(activeCountRow?.cnt ?? 0);
    return {
      ok: true as const,
      items,
      total,
      hasMore: safeOffset + items.length < total,
      activeCount,
    };
  }

  private buildListBaseQuery(tenantId: string) {
    return this.db
      .selectFrom('van_discount_approval_otps as o')
      .leftJoin('delivery_representatives as br', (join) =>
        join.onRef('br.id', '=', 'o.rep_id').onRef('br.tenant_id', '=', 'o.tenant_id'),
      )
      .leftJoin('delivery_representatives as cr', (join) =>
        join.onRef('cr.id', '=', 'o.consumed_rep_id').onRef('cr.tenant_id', '=', 'o.tenant_id'),
      )
      .where('o.tenant_id', '=', tenantId);
  }

  async revokeOtp(auth: AuthContext, id: number, options?: { now?: Date }) {
    const scope = requireTenantScope(auth);
    const now = options?.now ?? new Date();
    const row = await this.db
      .selectFrom('van_discount_approval_otps')
      .select(['id', 'code_hint', 'consumed_at', 'revoked_at'])
      .where('id', '=', Number(id))
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();
    if (!row) {
      throw new AppError('كود الموافقة غير موجود', 'DISCOUNT_OTP_NOT_FOUND', 404);
    }
    if (row.consumed_at) {
      throw new AppError(
        'تم استخدام هذا الكود بالفعل على فاتورة ولا يمكن إلغاؤه',
        'DISCOUNT_OTP_ALREADY_CONSUMED',
        409,
      );
    }
    if (row.revoked_at) {
      return { ok: true as const, revoked: true, alreadyRevoked: true };
    }
    await this.db
      .updateTable('van_discount_approval_otps')
      .set({
        revoked_at: now,
        revoked_by_user_id: Number(auth.userId),
      })
      .where('id', '=', Number(id))
      .where('tenant_id', '=', scope.tenantId)
      .where('consumed_at', 'is', null)
      .execute();

    if (this.audit && typeof this.audit.logWithExecutor === 'function') {
      await this.audit
        .logWithExecutor(
          this.db,
          'إلغاء كود موافقة خصم (OTP)',
          `ألغى المستخدم ${auth.username} (#${auth.userId}) كود موافقة الخصم #${id} (ينتهي بـ **${row.code_hint}) قبل استخدامه`,
          auth,
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_SALE },
        )
        .catch(() => undefined);
    }
    return { ok: true as const, revoked: true, alreadyRevoked: false };
  }
}
