import { sql } from 'kysely';
import { AppError } from '../../../common/errors/app-error';

/** Prompt 4 sale gates: offline uniqueness/policy, online-order exact
 * match, dashboard-source and tax-exemption authority. Pure/DB helpers
 * imported by the create-sale phases and the regression spec. */

export function hasSaleAuthority(auth: any, permissions: string[]): boolean {
  if (!auth) return false;
  if (auth.role === 'admin' || auth.role === 'super_admin') return true;
  const perms: string[] = Array.isArray(auth.permissions) ? auth.permissions : [];
  return perms.includes('*') || permissions.some((p) => perms.includes(p));
}

export function assertDashboardSourceAllowed(auth: any, source: string, internalTerms: boolean): void {
  if (source !== 'dashboard' || internalTerms) return;
  if (hasSaleAuthority(auth, ['canEditInvoices', 'canManageSettings'])) return;
  throw new AppError(
    'إنشاء فاتورة من لوحة التحكم يحتاج صلاحية تعديل الفواتير أو إدارة الإعدادات',
    'DASHBOARD_SALE_PERMISSION_REQUIRED',
    403,
  );
}

/** Exempting a taxed tenant's invoice needs sale authority or a manager PIN
 * that the passed authorizer accepts; shared by create and edit. */
export async function assertTaxExemptionAllowed(
  auth: any,
  payloadTaxRate: number,
  configuredTaxRate: unknown,
  internalTerms: boolean,
  managerPin: string | undefined,
  verifyManagerPin: (pin: string) => Promise<unknown>,
): Promise<void> {
  const configured = Number(configuredTaxRate || 0);
  if (!(configured > 0) || Number(payloadTaxRate || 0) !== 0 || internalTerms) return;
  if (hasSaleAuthority(auth, ['canManageSettings', 'accounting', 'canEditInvoices'])) return;
  const pin = String(managerPin || '').trim();
  if (pin) {
    await verifyManagerPin(pin);
    return;
  }
  throw new AppError(
    'إعفاء الفاتورة من الضريبة يحتاج صلاحية محاسبة أو تعديل فواتير أو رقم مدير',
    'TAX_EXEMPTION_PERMISSION_REQUIRED',
    403,
  );
}

export const ONLINE_ORDER_CONVERTIBLE_STATUSES = ['pending', 'confirmed', 'processing'];

export function assertOnlineOrderExactMatch(order: any, normalized: any, customerPhone?: string | null): void {
  if (!ONLINE_ORDER_CONVERTIBLE_STATUSES.includes(String(order?.status || ''))) {
    throw new AppError('حالة طلب المتجر لا تسمح بإصدار فاتورة', 'ORDER_NOT_CONVERTIBLE', 400);
  }
  let orderItems: any[] = [];
  try {
    const raw = order.items_json;
    orderItems = (typeof raw === 'string' ? JSON.parse(raw) : raw) || [];
  } catch {
    orderItems = [];
  }
  if (!Array.isArray(orderItems) || orderItems.length === 0) {
    throw new AppError('بنود طلب المتجر غير صالحة', 'ONLINE_ORDER_MISMATCH', 422);
  }
  const aggregate = (rows: any[], qtyOf: (r: any) => number) => {
    const map = new Map<number, number>();
    for (const row of rows) {
      const pid = Number(row.productId ?? row.product_id ?? 0);
      const qty = qtyOf(row);
      if (!(pid > 0) || !Number.isFinite(qty) || qty <= 0) return null;
      map.set(pid, Number(((map.get(pid) || 0) + qty).toFixed(6)));
    }
    return map;
  };
  const expected = aggregate(orderItems, (r) => Number(r.quantity ?? r.qty ?? 1));
  const actual = aggregate(normalized.items || [], (r) => Number(r.qty || 0) * Number(r.unitMultiplier || 1));
  const mismatch =
    !expected ||
    !actual ||
    expected.size !== actual.size ||
    [...expected].some(([pid, qty]) => Math.abs(Number(actual.get(pid) || 0) - qty) > 0.0001);
  if (mismatch) {
    throw new AppError('بنود الفاتورة أو كمياتها لا تطابق طلب المتجر بالضبط', 'ONLINE_ORDER_MISMATCH', 422);
  }
  const orderPhone = String(order.customer_phone || '').replace(/\D/g, '');
  const salePhone = String(customerPhone || normalized.customerPhone || '').replace(/\D/g, '');
  if (orderPhone && salePhone && orderPhone !== salePhone) {
    throw new AppError('عميل الفاتورة لا يطابق عميل طلب المتجر', 'ONLINE_ORDER_CUSTOMER_MISMATCH', 422);
  }
  if (orderPhone && !salePhone && normalized.customerId) {
    // A registered customer was chosen but carries no phone to prove it
    // is the order customer; the caller resolves the phone before here
    // when it can. No phone on either side is not a mismatch by itself.
    return;
  }
}

export async function assertOfflineSaleUniqueAndAllowed(
  trx: any,
  tenantId: string,
  offlineDocNo: string,
): Promise<void> {
  const docNo = String(offlineDocNo || '').trim();
  if (!docNo || docNo.length > 120) {
    throw new AppError('رقم إيصال البيع دون اتصال غير صالح', 'OFFLINE_DOC_NO_INVALID', 400);
  }
  const policy = await trx
    .selectFrom('settings')
    .select(['value'])
    .where('tenant_id', '=', tenantId)
    .where('key', '=', 'posOfflineSalesEnabled')
    .executeTakeFirst()
    .catch(() => null);
  const rawPolicy = policy?.value;
  if (rawPolicy === false || rawPolicy === 'false' || rawPolicy === '0') {
    throw new AppError('البيع دون اتصال معطل في إعدادات المنشأة', 'OFFLINE_SALES_DISABLED', 403);
  }
  await sql`select pg_advisory_xact_lock(hashtextextended(${`offline-sale:${tenantId}:${docNo}`}, 0))`.execute(trx);
  // INV-P5-WRITE-BLOCK-TTL-OFFLINE-QUEUE: the offline tag is stored
  // in sales.note (singular - InsertSaleAndStockService writes
  // `note: saleNote`). This probe used to read a non-existent
  // 'notes' key through to_jsonb, so it matched nothing and the
  // same offlineDocNo resent under a NEW idempotency key posted a
  // duplicate sale. Read the actual stored 'note' value through
  // to_jsonb(sales): hand-DDL sales tables in specs may lack the
  // note column entirely, where a direct `note` reference fails
  // with column "note" does not exist, while the to_jsonb form
  // yields null there and the real value where the column exists.
  // strpos keeps it an exact substring test, so %/_ in a doc
  // number can never act as LIKE wildcards and false-match a
  // different receipt.
  const tag = `[إيصال أوفلاين: ${docNo}]`;
  const existing = await trx
    .selectFrom('sales')
    .select(['id'])
    .where('tenant_id', '=', tenantId)
    .where(sql<boolean>`strpos(coalesce(to_jsonb(sales)->>'note', ''), ${tag}) > 0`)
    .executeTakeFirst();
  if (existing) {
    throw new AppError('تمت مزامنة إيصال البيع دون اتصال هذا من قبل', 'OFFLINE_DOC_ALREADY_SYNCED', 409);
  }
}
