import type { Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import { AppError } from '../../common/errors/app-error';
import { runWithoutTenantScope } from '../../core/tenant/tenant-scope.storage';
import { verifyPassword } from '../../core/auth/utils/password-hasher';
import { generatePhoneSearchVariants } from '../../core/utils/phone-utils';

/** Prompt 3 [5-9/X9/X20]: strict cap on customer-login candidate rows. */
export const CUSTOMER_LOGIN_CANDIDATE_LIMIT = 10;

/**
 * Resolve exactly one freight-portal customer for phone+PIN.
 * Indexed phone-variant filtered query with a strict limit — never
 * load every customer in every tenant (with PIN hashes) and pick
 * the first phone match in a random tenant. Ambiguous multi-tenant
 * matches require an explicit companyCode; failures are counted by
 * the caller only in its phone+scope limiter bucket.
 */
export async function resolveMaritimeCustomerLogin(
  db: Kysely<Database>,
  rawPhone: string,
  pinCode: string,
  companyScope: string | undefined,
) {
  const cleanDigits = rawPhone.replace(/\D/g, '');
  const cleanNoCountry = cleanDigits.startsWith('20')
    ? cleanDigits.slice(2)
    : cleanDigits.startsWith('0')
      ? cleanDigits.slice(1)
      : cleanDigits;

  let tenantFilter = companyScope ? String(companyScope).trim() : undefined;
  if (tenantFilter) {
    const tenantRow = await db
      .selectFrom('tenants')
      .select(['id', 'slug'])
      .where((eb) => eb.or([eb('id', '=', tenantFilter!), eb('slug', '=', tenantFilter!)]))
      .executeTakeFirst()
      .catch(() => undefined);
    if (tenantRow?.id) tenantFilter = tenantRow.id;
  }

  let query = db
    .selectFrom('customers')
    .select([
      'id',
      'name',
      'phone',
      'company_name',
      'address',
      'balance',
      'credit_limit',
      'is_active',
      'tenant_id',
      'account_id',
      'portal_pin_hash',
      'portal_pin_salt',
      'portal_token',
    ])
    .where('is_active', '=', true)
    .where('phone', 'in', generatePhoneSearchVariants(rawPhone))
    .limit(CUSTOMER_LOGIN_CANDIDATE_LIMIT + 1);
  if (tenantFilter) query = query.where('tenant_id', '=', tenantFilter);

  const matchingCustomers = tenantFilter
    ? await query.execute()
    : await runWithoutTenantScope('portal:customer-phone-lookup', () => query.execute());

  if (matchingCustomers.length > CUSTOMER_LOGIN_CANDIDATE_LIMIT) {
    throw new AppError(
      'رقم الهاتف مسجل لدى أكثر من منشأة. يرجى تحديد كود المنشأة لتسجيل الدخول.',
      'MULTIPLE_TENANTS',
      401,
    );
  }

  const phoneMatches = matchingCustomers.filter((c) => {
    const cPhone = String(c.phone || '').replace(/\D/g, '');
    const cPhoneNoCountry = cPhone.startsWith('20')
      ? cPhone.slice(2)
      : cPhone.startsWith('0')
        ? cPhone.slice(1)
        : cPhone;
    return cPhone === cleanDigits || cPhoneNoCountry === cleanNoCountry || c.phone === rawPhone;
  });
  if (phoneMatches.length === 0) {
    throw new AppError('لم يتم العثور على حساب عميل مسجل بهذا الرقم', 'UNAUTHORIZED_CUSTOMER', 401);
  }

  // PINs verify only against the stored bcrypt hash; no default PIN,
  // no plaintext fallback; a customer with no hash fails closed.
  const pinChecks = await Promise.all(
    phoneMatches.map(async (c) => {
      if (!c.portal_pin_hash) return false;
      const check = await verifyPassword(pinCode, String(c.portal_pin_hash), String(c.portal_pin_salt || ''));
      return check.valid;
    }),
  );
  const matchedList = phoneMatches.filter((_, idx) => pinChecks[idx]);
  if (matchedList.length === 0) {
    if (phoneMatches.every((c) => !c.portal_pin_hash)) {
      throw new AppError(
        'لم يتم تعيين رمز دخول لهذا الحساب بعد، يرجى التواصل مع الإدارة لتعيين رمز جديد',
        'PORTAL_PIN_NOT_SET',
        401,
      );
    }
    throw new AppError('رمز الدخول السري (PIN) غير صحيح', 'UNAUTHORIZED_CUSTOMER', 401);
  }
  if (matchedList.length > 1) {
    throw new AppError(
      'رقم الهاتف مسجل لدى أكثر من منشأة بنفس رمز الدخول. يرجى تحديد كود المنشأة لتسجيل الدخول.',
      'MULTIPLE_TENANTS',
      401,
    );
  }
  return matchedList[0];
}
