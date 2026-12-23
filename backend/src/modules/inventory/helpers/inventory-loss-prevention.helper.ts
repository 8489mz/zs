import { sql, type Kysely, type Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../../../common/errors/app-error';
import {
  assertWriteOffApproval,
  loadAntiTheftSettings,
  writeOffUnitValue,
} from '../../../common/utils/anti-theft-settings.util';
import { authorizeManagerSecret, isSoloAdminOverride } from '../../../common/utils/manager-approval';
import type { WhatsAppAlertPort } from '../../../common/utils/whatsapp-alert.port';

type DbOrTx = Kysely<Database> | Transaction<Database>;

export async function assertWriteOffManagerPassword(
  trx: DbOrTx,
  auth: AuthContext,
  secret: string | undefined,
  messages: { requiredMsg: string; requiredCode: string; passwordOnlyMsg: string; passwordOnlyCode: string },
): Promise<{ authorizedById: number | null; authorizedByName: string }> {
  const normalized = String(secret || '').trim();
  if (!normalized) {
    throw new AppError(messages.requiredMsg, messages.requiredCode, 403);
  }
  const approval = await authorizeManagerSecret(trx, auth, normalized);
  if (approval.mode !== 'account' || !approval.authorizedById) {
    throw new AppError(messages.passwordOnlyMsg, messages.passwordOnlyCode, 403);
  }
  return { authorizedById: approval.authorizedById, authorizedByName: approval.authorizedByName };
}

export async function resolveTransferAntiTheftContext(
  trx: DbOrTx,
  tenantId: string,
  payload: {
    carrierEmployeeId?: number;
    carrierName?: string;
    recipientName?: string;
    managerPin?: string;
    items?: Array<{ productId: number; qty: number }>;
  },
  hasDestinationLocation: boolean,
  issueMode: 'transfer_to_branch_stock' | 'final_issue',
  auth: AuthContext,
): Promise<{
  effectiveIssueMode: 'transfer_to_branch_stock' | 'final_issue';
  carrierEmployeeId: number | null;
  carrierName: string | null;
  approvedById: number | null;
}> {
  const antiTheft = await loadAntiTheftSettings(trx, tenantId);
  const effectiveIssueMode =
    antiTheft.strictTwoStepTransfers && hasDestinationLocation && issueMode === 'final_issue'
      ? 'transfer_to_branch_stock'
      : issueMode;

  // A final issue to a consumption sink (no destination location) is
  // a write-off of the WHOLE document: it passes the one anti-theft
  // gate on the summed item value. A final issue TO a location is a
  // move (paired IN leg) and loses nothing, so it is not gated here.
  let approvedById: number | null = null;
  if (effectiveIssueMode === 'final_issue' && !hasDestinationLocation) {
    const items = payload.items || [];
    const productIds = [...new Set(items.map((item) => Number(item.productId)).filter((id) => id > 0))];
    const products = productIds.length
      ? await trx
          .selectFrom('products')
          .select([
            'id',
            'cost_price',
            // to_jsonb: minimal schemas without retail_price yield null.
            sql<string | null>`to_jsonb(products)->>'retail_price'`.as('retail_price'),
          ])
          .where('id', 'in', productIds)
          .where('tenant_id', '=', tenantId)
          .execute()
      : [];
    const valueById = new Map(
      products.map((product) => [Number(product.id), writeOffUnitValue(product.cost_price, product.retail_price)]),
    );
    let lossValue = 0;
    let valueKnown = items.length > 0;
    for (const item of items) {
      const value = valueById.get(Number(item.productId));
      if (!value || !value.valueKnown) valueKnown = false;
      lossValue += Math.max(0, Number(item.qty || 0)) * (value?.unitValue || 0);
    }
    const approval = await assertWriteOffApproval(trx, {
      tenantId,
      auth,
      lossValue,
      hasLoss: items.some((item) => Number(item.qty || 0) > 0),
      valueKnown,
      managerPin: payload.managerPin,
      requiredMsg: 'الصرف النهائي من المخزون يتطلب اعتماد مدير محدد (درع منع السرقة)',
      requiredCode: 'FINAL_ISSUE_APPROVAL_REQUIRED',
      passwordOnlyMsg: 'اعتماد الصرف النهائي يتطلب كلمة مرور مدير محدد وليس رمزاً مشتركاً',
      passwordOnlyCode: 'FINAL_ISSUE_APPROVAL_REQUIRED',
    });
    approvedById = approval.approvedById;
  }

  const carrierEmployeeId = payload.carrierEmployeeId ? Number(payload.carrierEmployeeId) : null;
  let carrierName = String(payload.carrierName || payload.recipientName || '').trim() || null;
  if (carrierEmployeeId && !carrierName) {
    const emp = await trx
      .selectFrom('users')
      .select(['username', 'display_name'])
      .where('id', '=', carrierEmployeeId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (emp) carrierName = String(emp.display_name || emp.username || '').trim() || null;
  }

  return { effectiveIssueMode, carrierEmployeeId, carrierName, approvedById };
}

export async function assertTransferMakerChecker(
  trx: DbOrTx,
  tenantId: string,
  createdBy: number | null | undefined,
  auth: AuthContext,
): Promise<void> {
  const antiTheft = await loadAntiTheftSettings(trx, tenantId);
  if (antiTheft.strictTwoStepTransfers && createdBy != null && Number(createdBy) === Number(auth.userId)) {
    const soloAdmin = await isSoloAdminOverride(trx, tenantId, auth);
    if (!soloAdmin) {
      throw new AppError(
        'لا يجوز لمن أنشأ إذن التحويل استلامه بنفسه؛ يجب الاستلام من مستخدم آخر (فصل المهام مفعّل)',
        'TRANSFER_SELF_RECEIVE_FORBIDDEN',
        403,
      );
    }
  }
}

export async function loadCategoryStockItemsForTwoStep(
  db: DbOrTx,
  tenantId: string,
  categoryId: number,
  fromLocationId: number,
): Promise<Array<{ productId: number; qty: number }>> {
  const antiTheft = await loadAntiTheftSettings(db, tenantId);
  if (!antiTheft.strictTwoStepTransfers) return [];
  const stocks = await db
    .selectFrom('product_location_stock as pls')
    .innerJoin('products as p', (join) =>
      join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
    )
    .select(['pls.product_id', 'pls.qty'])
    .where('p.category_id', '=', categoryId)
    .where('pls.location_id', '=', fromLocationId)
    .where('pls.qty', '>', 0)
    .where('p.tenant_id', '=', tenantId)
    .execute();
  if (stocks.length === 0) {
    throw new AppError('No stock found for this category in the source location', 'NO_STOCK', 400);
  }
  return stocks.map((s) => ({ productId: Number(s.product_id), qty: Number(s.qty) }));
}

export async function sendTransferShortageWhatsAppAlert(
  db: Kysely<Database>,
  whatsappService: WhatsAppAlertPort | undefined,
  tenantId: string,
  meta: { docNo: string; carrierName: string; totalShortfallQty: number; varianceReason: string; receiverName: string },
): Promise<void> {
  if (!whatsappService) return;
  const tenant = await db
    .selectFrom('tenants')
    .select(['business_name', 'owner_phone'])
    .where('id', '=', tenantId)
    .executeTakeFirst();
  if (!tenant?.owner_phone) return;
  const text =
    `*درع منع الخسائر - إنذار فاقد/عجز في تحويل مخزني*\n` +
    `*${tenant.business_name || 'إدارة المخازن'}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `رقم الإذن: *${meta.docNo}*\n` +
    `المستلم: ${meta.receiverName}\n` +
    (meta.carrierName ? `الناقل / حامل البضاعة: *${meta.carrierName}*\n` : '') +
    `إجمالي الكمية المفقودة: *${meta.totalShortfallQty}*\n` +
    `السبب المسجل: ${meta.varianceReason}\n\n` +
    `_يرجى المراجعة الفورية مع أمين المخزن والناقل._`;
  void whatsappService.sendRawMessage(tenantId, tenant.owner_phone, text).catch(() => undefined);
}

export async function sendDamageWhatsAppAlert(
  db: Kysely<Database>,
  whatsappService: WhatsAppAlertPort | undefined,
  tenantId: string,
  meta: {
    productName: string;
    locationName: string;
    qty: number;
    totalCost: number;
    reason: string;
    note: string;
    actorName: string;
    approvedByName?: string;
  },
): Promise<void> {
  if (!whatsappService) return;
  const tenant = await db
    .selectFrom('tenants')
    .select(['business_name', 'owner_phone'])
    .where('id', '=', tenantId)
    .executeTakeFirst();
  if (!tenant?.owner_phone) return;
  const text =
    `*درع منع الخسائر - إنذار تسجيل تالف/هالك مخزني*\n` +
    `*${tenant.business_name || 'إدارة المخازن'}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `الصنف: *${meta.productName}*\n` +
    `المخزن: ${meta.locationName}\n` +
    `الكمية: *${meta.qty}*\n` +
    `التكلفة: *${meta.totalCost.toLocaleString('en-US')}*\n` +
    `المسجل: ${meta.actorName}\n` +
    (meta.approvedByName ? `المعتمد: ${meta.approvedByName}\n` : '') +
    `السبب: ${meta.note || meta.reason}\n\n` +
    `_يرجى التحقق من البضاعة التالفة فعلياً._`;
  void whatsappService.sendRawMessage(tenantId, tenant.owner_phone, text).catch(() => undefined);
}

export async function generateStockTransferDocNo(trx: DbOrTx, transferId: number, tenantId: string): Promise<string> {
  const settingRow = await trx
    .selectFrom('settings')
    .select(['value'])
    .where('key', '=', 'invoiceNumberingScheme')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  let scheme = 'daily';
  if (settingRow?.value) {
    try {
      scheme = JSON.parse(settingRow.value);
    } catch {
      scheme = String(settingRow.value);
    }
  }
  if (scheme === 'sequential') return `ZTR-${transferId}`;
  const now = new Date();
  const datePrefix = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  return `ZTR-${datePrefix}-${String(transferId).padStart(4, '0')}`;
}

export function groupTransferItemsByTransfer(
  items: Array<{
    id: unknown;
    transfer_id: unknown;
    product_id: unknown;
    product_name?: unknown;
    qty?: unknown;
    serial_tracking?: unknown;
    batch_tracking?: unknown;
  }>,
): Map<string, Record<string, unknown>[]> {
  const byTransfer = new Map<string, Record<string, unknown>[]>();
  for (const item of items) {
    const key = String(item.transfer_id);
    if (!byTransfer.has(key)) byTransfer.set(key, []);
    const serialTracking: unknown =
      typeof item.serial_tracking === 'string' ? JSON.parse(item.serial_tracking) : item.serial_tracking;
    const batchTracking: unknown =
      typeof item.batch_tracking === 'string' ? JSON.parse(item.batch_tracking) : item.batch_tracking;
    byTransfer.get(key)!.push({
      id: String(item.id),
      productId: String(item.product_id),
      productName: item.product_name || '',
      qty: Number(item.qty || 0),
      serialTracking: Array.isArray(serialTracking) ? serialTracking : [],
      batchTracking: Array.isArray(batchTracking) ? batchTracking : [],
    });
  }
  return byTransfer;
}

export async function loadSingleStockTransfer(
  executor: DbOrTx,
  transferId: number,
  tenantId: string,
): Promise<Record<string, unknown> | null> {
  const t = await executor
    .selectFrom('stock_transfers as t')
    .leftJoin('stock_locations as fl', (join) =>
      join.onRef('fl.id', '=', 't.from_location_id').onRef('fl.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('stock_locations as tl', (join) =>
      join.onRef('tl.id', '=', 't.to_location_id').onRef('tl.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('branches as fb', (join) =>
      join.onRef('fb.id', '=', 't.from_branch_id').onRef('fb.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('branches as tb', (join) =>
      join.onRef('tb.id', '=', 't.to_branch_id').onRef('tb.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('users as cu', (join) =>
      join.onRef('cu.id', '=', 't.created_by').onRef('cu.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('users as ru', (join) =>
      join.onRef('ru.id', '=', 't.received_by').onRef('ru.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('users as xu', (join) =>
      join.onRef('xu.id', '=', 't.cancelled_by').onRef('xu.tenant_id', '=', 't.tenant_id'),
    )
    .select([
      't.id',
      't.doc_no',
      't.from_location_id',
      't.to_location_id',
      't.from_branch_id',
      't.to_branch_id',
      't.status',
      't.note',
      't.recipient_name',
      sql<number | null>`NULLIF(to_jsonb(t)->>'carrier_employee_id', '')::integer`.as('carrier_employee_id'),
      sql<string | null>`to_jsonb(t)->>'carrier_name'`.as('carrier_name'),
      sql<string | null>`to_jsonb(t)->>'in_transit_alerted_at'`.as('in_transit_alerted_at'),
      't.received_at',
      't.cancelled_at',
      't.created_at',
      'fl.name as from_location_name',
      'tl.name as to_location_name',
      'fb.name as from_branch_name',
      'tb.name as to_branch_name',
      'cu.username as created_by_name',
      'ru.username as received_by_name',
      'xu.username as cancelled_by_name',
    ])
    .where('t.id', '=', transferId)
    .where('t.tenant_id', '=', tenantId)
    .executeTakeFirst();

  if (!t) return null;

  const items = await executor
    .selectFrom('stock_transfer_items')
    .select(['id', 'transfer_id', 'product_id', 'product_name', 'qty', 'serial_tracking', 'batch_tracking'])
    .where('transfer_id', '=', transferId)
    .where('tenant_id', '=', tenantId)
    .orderBy('id', 'asc')
    .execute();

  const byTransfer = groupTransferItemsByTransfer(items);
  return {
    id: String(t.id),
    docNo: t.doc_no || `TR-${t.id}`,
    fromLocationId: String(t.from_location_id),
    toLocationId: t.to_location_id ? String(t.to_location_id) : '',
    fromBranchId: t.from_branch_id ? String(t.from_branch_id) : '',
    toBranchId: t.to_branch_id ? String(t.to_branch_id) : '',
    fromLocationName: t.from_location_name || '',
    toLocationName: t.to_location_name || '',
    fromBranchName: t.from_branch_name || '',
    toBranchName: t.to_branch_name || '',
    status: t.status || 'sent',
    note: t.note || '',
    recipientName: t.recipient_name || '',
    carrierEmployeeId: t.carrier_employee_id ? String(t.carrier_employee_id) : '',
    carrierName: t.carrier_name || '',
    inTransitAlertedAt: t.in_transit_alerted_at || '',
    receivedAt: t.received_at || '',
    cancelledAt: t.cancelled_at || '',
    createdBy: t.created_by_name || '',
    receivedBy: t.received_by_name || '',
    cancelledBy: t.cancelled_by_name || '',
    date: t.created_at,
    items: byTransfer.get(String(t.id)) || [],
  };
}

export async function buildStockTransferMutationResponse(
  executor: DbOrTx,
  transferId: number,
  tenantId: string,
  extra?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const stockTransfer = await loadSingleStockTransfer(executor, transferId, tenantId);
  return {
    ok: true,
    transferId: String(transferId),
    ...(extra ?? {}),
    stockTransfer,
    stockTransfers: stockTransfer ? [stockTransfer] : [],
  };
}

export async function assertTransferPeriodOpen(
  accountingPosting:
    | {
        assertPeriodOpen?: (trx: DbOrTx, tenantId: string, date: Date | string, accountIds?: number[]) => Promise<void>;
        assertOriginalDocumentPeriodOpen?: (
          trx: DbOrTx,
          params: { tenantId: string; originalEntryDate: Date | string; accountIds?: number[]; docLabel: string },
        ) => Promise<void>;
      }
    | null
    | undefined,
  trx: DbOrTx,
  tenantId: string,
  opts?: { originalEntryDate?: Date | string | null; docLabel?: string },
): Promise<void> {
  if (opts?.originalEntryDate && typeof accountingPosting?.assertOriginalDocumentPeriodOpen === 'function') {
    await accountingPosting.assertOriginalDocumentPeriodOpen(trx, {
      tenantId,
      originalEntryDate: opts.originalEntryDate,
      accountIds: [],
      docLabel: opts.docLabel || 'إذن التحويل المخزني',
    });
  }
  if (typeof accountingPosting?.assertPeriodOpen === 'function') {
    await accountingPosting.assertPeriodOpen(trx, tenantId, new Date(), []);
  }
}
