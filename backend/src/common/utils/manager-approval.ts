import { Kysely, sql, Transaction } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { createPasswordRecord, verifyPassword } from '../../core/auth/utils/password-hasher';
import { timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors/app-error';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import { ADMIN_MIN_PASSWORD_LENGTH } from '../../core/auth/utils/password-policy';
import { LoginAttemptLimiter } from './login-attempt-limiter';

type DbOrTx = Kysely<Database> | Transaction<Database>;

type ManagerUserRow = {
  id?: number | string | null;
  username?: string | null;
  role?: 'super_admin' | 'admin' | 'cashier' | string | null;
  password_hash?: string | null;
  password_salt?: string | null;
};

type SettingsRow = { key?: string | null; value?: string | null };

/** The keys that can hold the shared manager PIN (legacy aliases included). */
export const MANAGER_PIN_SETTING_KEYS = ['managerPin', 'managerApprovalPin', 'manager_pin'];

const BCRYPT_PREFIXES = ['$2a$', '$2b$', '$2y$'];

/**
 * Brute-force bound for the manager secret itself. The PIN space is
 * small (4-10 digits) and every wrong guess used to cost one bcrypt
 * compare per admin account with no limit at all. Now: 5 wrong secrets
 * per tenantId:userId inside 15 minutes lock further manager-secret
 * attempts for 15 minutes, and the 3rd failure writes a security audit
 * event. This guards ONLY the manager-secret path — it adds no
 * approval or password demand to POS sale/return/shift-close, and a
 * locked approval never blocks the cashier's own daily workflow.
 * In-memory like LoginAttemptLimiter's other users: resets on restart.
 */
export const MANAGER_SECRET_MAX_FAILURES = 5;
export const MANAGER_SECRET_WINDOW_MS = 15 * 60 * 1000;
export const MANAGER_SECRET_AUDIT_AT_FAILURES = 3;
/** Stable audit event_code (registered in AUDIT_EVENT_CODES). */
export const MANAGER_SECRET_FAILURE_EVENT_CODE = 'MANAGER_SECRET_REPEATED_FAILURE';
/**
 * CPU bound per attempt: at most this many bcrypt admin-password
 * compares (plus the one PIN compare). Legacy sha256 rows are cheap
 * and not counted. The acting user, when an admin, is compared first
 * so their own password always fits inside the bound.
 */
export const MANAGER_SECRET_MAX_BCRYPT_COMPARISONS = 10;

const managerSecretLimiter = new LoginAttemptLimiter(
  MANAGER_SECRET_MAX_FAILURES,
  MANAGER_SECRET_WINDOW_MS,
  MANAGER_SECRET_WINDOW_MS,
);

function managerSecretKey(tenantId: string, auth: AuthContext): string {
  return `${tenantId}:${auth.userId ?? 'unknown'}`;
}

/**
 * Security audit event at the failure threshold, written through the
 * same queryable the approval runs on (no AuditService reaches this
 * shared helper). Best-effort: an audit write must never mask the
 * MANAGER_AUTH_INVALID outcome or turn a wrong PIN into a 500 — but
 * note a caller running inside a transaction that then rolls back on
 * the throw also rolls this row back; callers on the plain db handle
 * keep it. The secret itself is never recorded.
 */
async function recordManagerSecretFailureAudit(
  queryable: DbOrTx,
  auth: AuthContext,
  scope: { tenantId: string; accountId: string },
  failures: number,
): Promise<void> {
  try {
    await queryable
      .insertInto('audit_logs')
      .values({
        action: 'محاولات فاشلة متكررة لرمز المدير',
        details: `تم تسجيل ${failures} محاولات فاشلة لإدخال رمز المدير أو كلمة مروره من المستخدم ${String(auth.username || auth.userId || 'غير معروف')} خلال 15 دقيقة`,
        event_code: MANAGER_SECRET_FAILURE_EVENT_CODE,
        target_tenant_id: null,
        created_by: auth.userId ?? null,
        impersonated_by: auth.impersonatedBy ?? null,
        tenant_id: scope.tenantId,
        account_id: scope.accountId,
      })
      .execute();
  } catch {
    // Best-effort only; the failure outcome below is unchanged.
  }
}

/**
 * INV-REST-MANAGER-PIN-HASHED: a stored manager PIN is a bcrypt hash.
 * Mirrors the unexported check in password-hasher (same prefixes).
 */
export function isBcryptHash(value: string): boolean {
  return BCRYPT_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/**
 * INV-REST-MANAGER-PIN-HASHED: hash a manager PIN with bcrypt — the same
 * mechanism as developerMasterPasswordHash (10 rounds, via
 * createPasswordRecord). The hash, never the PIN, is what gets stored.
 */
export async function hashManagerPin(pin: string): Promise<string> {
  const { hash } = await createPasswordRecord(pin);
  return hash;
}

function safeStringEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

/**
 * The one manager-approval check (INV-SPIRIT-MANAGER-APPROVAL-SHARED).
 * A secret is accepted in exactly two forms, and no other: the shared
 * manager PIN from settings (keys managerPin / managerApprovalPin /
 * manager_pin, JSON-string or plain) — stored as a bcrypt hash and
 * compared via bcrypt, never in plaintext — or the login password of an
 * ACTIVE admin / super_admin account. A legacy plaintext stored PIN still
 * verifies once, and is hashed in place on that first success, so the
 * tenant is never asked to re-enter a PIN it may not remember. The shared
 * manager PIN is set in exactly one place (Settings > Security); every
 * approval screen says the same field accepts the PIN or the manager password.
 * Extracted verbatim from SalesAuthorizationService so purchase
 * edit/cancel verify the same secret the sale paths do — never a
 * second, drifting copy of the rule.
 */
export async function authorizeManagerSecret(
  queryable: DbOrTx,
  auth: AuthContext,
  secret: string,
): Promise<{ mode: 'pin' | 'account'; authorizedByName: string; authorizedById?: number }> {
  const scope = requireTenantScope(auth);
  const { tenantId } = scope;

  const normalizedSecret = String(secret || '').trim();
  if (!normalizedSecret) {
    throw new AppError('أدخل رمز المدير أو كلمة المرور', 'MANAGER_AUTH_REQUIRED', 400);
  }

  // Lockout is checked before any bcrypt work, so a locked key costs
  // no CPU at all. Only this manager-secret path is locked — never
  // the cashier's sale/return/shift-close workflow.
  const limiterKey = managerSecretKey(tenantId, auth);
  const lockedRemainingMs = managerSecretLimiter.lockedRemainingMs(limiterKey);
  if (lockedRemainingMs > 0) {
    const remainingMinutes = Math.ceil(lockedRemainingMs / 60000);
    throw new AppError(
      `تم إيقاف محاولات إدخال رمز المدير مؤقتاً لتجاوز الحد المسموح. أعد المحاولة خلال ${remainingMinutes} دقيقة.`,
      'MANAGER_AUTH_RATE_LIMITED',
      429,
    );
  }

  const storedPin = await getManagerPin(queryable, tenantId);
  if (storedPin) {
    if (isBcryptHash(storedPin.value)) {
      // Stored as a bcrypt hash: compare via bcrypt, never in plaintext.
      const check = await verifyPassword(normalizedSecret, storedPin.value, '');
      if (check.valid) {
        managerSecretLimiter.recordSuccess(limiterKey);
        return { mode: 'pin', authorizedByName: 'اعتماد المدير' };
      }
    } else if (safeStringEquals(normalizedSecret, storedPin.value)) {
      // Legacy plaintext stored value: accept once, then hash it in place
      // so the next verification is bcrypt-only. The tenant is never
      // asked to re-enter a PIN it may not remember, and a wrong PIN
      // still fails closed below.
      await migrateManagerPinToHash(queryable, tenantId, storedPin.key, normalizedSecret);
      managerSecretLimiter.recordSuccess(limiterKey);
      return { mode: 'pin', authorizedByName: 'اعتماد المدير' };
    }
  }

  // A secret shorter than the admin password minimum can only be the
  // shared PIN, never an admin login password — do not burn one
  // bcrypt compare per admin account on a short PIN guess.
  if (normalizedSecret.length >= ADMIN_MIN_PASSWORD_LENGTH) {
    const managerUsers = (await queryable
      .selectFrom('users')
      .select(['id', 'username', 'role', 'password_hash', 'password_salt'])
      .where('is_active', '=', true)
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where((eb) => eb.or([eb('role', '=', 'admin'), eb('role', '=', 'super_admin')]))
      .orderBy('id', 'asc')
      .execute()) as ManagerUserRow[];

    // Filter to rows that can verify at all, acting admin first, and
    // cap the expensive bcrypt compares per attempt (see the constant).
    const candidates = managerUsers
      .filter((managerUser) => String(managerUser.password_hash || '').length > 0)
      .sort((left, right) => {
        const leftIsActor = Number(left.id || 0) === Number(auth.userId || 0) ? 0 : 1;
        const rightIsActor = Number(right.id || 0) === Number(auth.userId || 0) ? 0 : 1;
        return leftIsActor - rightIsActor;
      });

    let bcryptComparisons = 0;
    for (const managerUser of candidates) {
      const passwordHash = String(managerUser.password_hash || '');
      if (isBcryptHash(passwordHash)) {
        if (bcryptComparisons >= MANAGER_SECRET_MAX_BCRYPT_COMPARISONS) continue;
        bcryptComparisons += 1;
      }
      const passwordCheck = await verifyPassword(
        normalizedSecret,
        passwordHash,
        String(managerUser.password_salt || ''),
      );
      if (!passwordCheck.valid) continue;
      managerSecretLimiter.recordSuccess(limiterKey);
      return {
        mode: 'account',
        authorizedById: Number(managerUser.id || 0) || undefined,
        authorizedByName: String(managerUser.username || 'المدير'),
      };
    }
  }

  const failures = managerSecretLimiter.recordFailure(limiterKey);
  if (failures === MANAGER_SECRET_AUDIT_AT_FAILURES) {
    await recordManagerSecretFailureAudit(queryable, auth, scope, failures);
  }
  throw new AppError('رمز المدير أو كلمة المرور غير صحيحة', 'MANAGER_AUTH_INVALID', 400);
}

type ManagerPinRow = { key: string; value: string };

async function getManagerPin(queryable: DbOrTx, tenantId: string): Promise<ManagerPinRow | null> {
  const result = await sql<SettingsRow>`
    select key, value from settings
    where key in ('managerPin', 'managerApprovalPin', 'manager_pin')
      and tenant_id = ${tenantId}
  `.execute(queryable);

  const row = result.rows?.find((candidate) => String(candidate.key || '').length > 0);
  if (!row || typeof row.value !== 'string' || !row.value.trim()) return null;
  try {
    const parsed = JSON.parse(row.value);
    if (typeof parsed === 'string' && parsed.trim()) return { key: String(row.key), value: parsed.trim() };
  } catch {
    return { key: String(row.key), value: row.value.trim() };
  }

  return null;
}

/**
 * INV-REST-MANAGER-PIN-HASHED: hash a legacy plaintext PIN in place on
 * first successful verification. Runs on the same queryable (a transaction
 * included), so a rolled-back approval never leaves a half-migrated PIN.
 */
async function migrateManagerPinToHash(queryable: DbOrTx, tenantId: string, key: string, pin: string): Promise<void> {
  const hash = await hashManagerPin(pin);
  await queryable
    .updateTable('settings')
    .set({ value: JSON.stringify(hash) })
    .where('key', '=', key)
    .where('tenant_id', '=', tenantId)
    .execute();
}

/**
 * INV-BROKER-MAKER-CHECKER-RESTORED: the maker-checker tenant-size
 * leg for broker-expense verification ONLY — true when ANOTHER active
 * admin/super_admin exists in the tenant. This is NOT the
 * second-manager rule (INV-SECOND-MANAGER-PASSWORD-REMOVED): no
 * second-manager password or approval is required by it; it only
 * decides whether the settler may verify their own expense
 * (maker-checker: creator != verifier). Exact semantics of the
 * tenant-size leg the original isSoloAdminOverride carried before
 * the admin-mod (role in admin/super_admin, is_active, same tenant,
 * id != actor). An inactive second admin does not count, and an
 * admin in another tenant does not count. Used by exactly one site:
 * verifyBrokerExpense in import-treasury.service.ts.
 */
export async function hasOtherActiveAdmin(queryable: DbOrTx, tenantId: string, userId: number): Promise<boolean> {
  const secondAdmin = await queryable
    .selectFrom('users')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('role', 'in', ['admin', 'super_admin'])
    .where('is_active', '=', true)
    .where('id', '!=', Number(userId))
    .limit(1)
    .executeTakeFirst();
  return !!secondAdmin;
}

/**
 * Solo-admin maker-checker override: true ONLY when the actor is an
 * admin/super_admin AND no other active admin/super_admin exists in
 * the tenant (`hasOtherActiveAdmin` === false). A single-admin tenant
 * can still complete operations with a logged override instead of
 * deadlocking, while multi-admin tenants enforce separation of duties
 * (maker != checker). A non-admin actor is never a solo override.
 */
export async function isSoloAdminOverride(queryable: DbOrTx, tenantId: string, auth: AuthContext): Promise<boolean> {
  if (auth.role !== 'admin' && auth.role !== 'super_admin') return false;
  const actorUserId = Number(auth.userId || 0);
  if (!Number.isFinite(actorUserId) || actorUserId <= 0) return false;
  return !(await hasOtherActiveAdmin(queryable, tenantId, actorUserId));
}
