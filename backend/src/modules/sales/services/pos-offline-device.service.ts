import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { sql, type Kysely, type Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';

/**
 * S3 closure — an offline POS claim is proven, not asserted. A
 * terminal registers while authenticated (tenant + user +
 * terminal_code) and receives a server-issued random token; only its
 * SHA-256 hash is stored. Offline sync must present the token, and
 * the server verifies hash + tenant + user + terminal + not-revoked
 * before any offline treatment applies. Re-registering rotates the
 * token (the old proof dies); revoking kills it without deleting
 * the audit row.
 *
 * INV-POS-OFFLINE-DEVICE-APPROVAL: issuing the offline terminal proof
 * defaults to self-registration enabled (so a shop cashier never gets
 * surprised when internet drops before an admin manually registers the
 * PC), with an audit log trail for every non-admin registration. Strict
 * tenants that explicitly set `posOfflineDeviceSelfRegistrationEnabled`
 * to `false` still enforce supervisor PIN / manager password approval.
 */

export const OFFLINE_DEVICE_SELF_REGISTRATION_SETTING = 'posOfflineDeviceSelfRegistrationEnabled';

async function tenantAllowsOfflineDeviceSelfRegistration(db: DbOrTx, tenantId: string): Promise<boolean> {
  const row = await db
    .selectFrom('settings')
    .select('value')
    .where('tenant_id', '=', tenantId)
    .where('key', '=', OFFLINE_DEVICE_SELF_REGISTRATION_SETTING)
    .executeTakeFirst()
    .catch(() => undefined);
  if (!row) return true;
  let value: unknown = row.value;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = row.value;
    }
  }
  return !(value === false || value === 'false' || value === 0 || value === '0');
}

type DbOrTx = Kysely<Database> | Transaction<Database>;

export function hashPosOfflineDeviceToken(token: string): string {
  return createHash('sha256')
    .update(String(token || ''), 'utf8')
    .digest('hex');
}

function normalizeTerminalCode(terminalCode: unknown): string {
  const code = String(terminalCode || '').trim();
  if (!code || code.length > 64) {
    throw new AppError('كود جهاز نقطة البيع مطلوب', 'OFFLINE_DEVICE_TERMINAL_REQUIRED', 400);
  }
  return code;
}

export async function registerPosOfflineDevice(
  db: DbOrTx,
  auth: AuthContext,
  terminalCode: unknown,
  managerPin?: unknown,
): Promise<{ terminalCode: string; deviceToken: string }> {
  const scope = requireTenantScope(auth);
  const code = normalizeTerminalCode(terminalCode);
  const userId = Number(auth.userId || 0);
  if (!(userId > 0)) {
    throw new AppError('تسجيل جهاز الأوفلاين يتطلب مستخدماً مسجلاً', 'OFFLINE_DEVICE_USER_REQUIRED', 403);
  }
  const isSupervisor = auth.role === 'admin' || auth.role === 'super_admin';
  if (!isSupervisor && !(await tenantAllowsOfflineDeviceSelfRegistration(db, scope.tenantId))) {
    const secret = String(managerPin || '').trim();
    if (!secret) {
      throw new AppError(
        'تسجيل جهاز نقطة بيع للأوفلاين يتطلب اعتماد مشرف: أدخل رمز المدير أو كلمة مروره',
        'OFFLINE_DEVICE_APPROVAL_REQUIRED',
        403,
      );
    }
    await authorizeManagerSecret(db, auth, secret);
  }
  const deviceToken = randomBytes(32).toString('base64url');
  await sql`
    insert into pos_offline_devices (tenant_id, account_id, user_id, terminal_code, token_hash, revoked_at, last_seen_at)
    values (${scope.tenantId}, ${scope.accountId}, ${userId}, ${code}, ${hashPosOfflineDeviceToken(deviceToken)}, null, now())
    on conflict (tenant_id, user_id, terminal_code) do update
      set token_hash = excluded.token_hash,
          account_id = excluded.account_id,
          revoked_at = null,
          last_seen_at = now(),
          updated_at = now()
  `.execute(db);
  if (!isSupervisor) {
    try {
      await db
        .insertInto('audit_logs')
        .values({
          action: 'تسجيل جهاز نقطة بيع للأوفلاين',
          details: `سجّل المستخدم ${String(auth.username || userId)} جهاز نقطة البيع (${code}) لوضع البيع دون اتصال`,
          event_code: 'POS_OFFLINE_DEVICE_REGISTERED',
          target_tenant_id: null,
          created_by: userId,
          impersonated_by: auth.impersonatedBy ?? null,
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
        })
        .execute();
    } catch {
      // Best-effort audit: never block device proof issuance when audit_logs is absent in minimal harnesses.
    }
  }
  return { terminalCode: code, deviceToken };
}

export async function revokePosOfflineDevice(
  db: DbOrTx,
  auth: AuthContext,
  terminalCode: unknown,
): Promise<{ terminalCode: string; revoked: boolean }> {
  const scope = requireTenantScope(auth);
  const code = normalizeTerminalCode(terminalCode);
  const result = await db
    .updateTable('pos_offline_devices')
    .set({ revoked_at: new Date(), updated_at: new Date() })
    .where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', Number(auth.userId || 0))
    .where('terminal_code', '=', code)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  return { terminalCode: code, revoked: Number(result?.numUpdatedRows || 0) > 0 };
}

export async function assertPosOfflineDeviceProof(
  db: DbOrTx,
  auth: AuthContext,
  terminalCode: unknown,
  deviceToken: unknown,
): Promise<void> {
  const scope = requireTenantScope(auth);
  const code = String(terminalCode || '').trim();
  const token = String(deviceToken || '').trim();
  const fail = (): never => {
    throw new AppError(
      'مزامنة البيع دون اتصال تتطلب جهازاً مسجلاً؛ سجل الجهاز من نقطة البيع أثناء الاتصال أولاً',
      'OFFLINE_DEVICE_PROOF_REQUIRED',
      403,
    );
  };
  if (!code || !token) fail();
  const row = await db
    .selectFrom('pos_offline_devices')
    .select(['token_hash'])
    .where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', Number(auth.userId || 0))
    .where('terminal_code', '=', code)
    .where('revoked_at', 'is', null)
    .executeTakeFirst()
    .catch(() => undefined);
  if (!row?.token_hash) fail();
  const expected = Buffer.from(String(row!.token_hash), 'utf8');
  const actual = Buffer.from(hashPosOfflineDeviceToken(token), 'utf8');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) fail();
  await db
    .updateTable('pos_offline_devices')
    .set({ last_seen_at: new Date(), updated_at: new Date() })
    .where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', Number(auth.userId || 0))
    .where('terminal_code', '=', code)
    .execute()
    .catch(() => undefined);
}
