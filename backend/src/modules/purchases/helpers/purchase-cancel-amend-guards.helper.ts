import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { assertPurchaseHasNoSettledAllocations } from './supplier-payment-allocation.helper';

/*
 * INV-PURCHASE-CANCEL-AMEND: the ONE upfront block assessment shared by
 * purchase cancel (posted path), purchase amend (cancel + reissue) and
 * the amend-eligibility read. A posted purchase may only be reversed
 * whole while nothing downstream has consumed it: no returns, no
 * capitalised landed cost, no settled payment (paid_amount, settled
 * allocations or paid schedules), the paying drawer shift still open,
 * no outbound stock movement on its lines after the receipt, no posted
 * stock count after it, and its original accounting period still open.
 * Anything else needs a purchase return / adjustment document in the
 * open period — the refusal says so in Arabic, specifically.
 *
 * Hand-DDL safe like the neighbouring helpers: optional tables are
 * probed with to_regclass and late columns are read via to_jsonb, so a
 * harness schema that predates a table/column never poisons the
 * transaction with a failed lookup. On the real schema every check runs.
 */

export interface PurchaseCancelAmendBlock {
  code: string;
  message: string;
  statusCode: number;
}

export type PurchaseCancelAmendMode = 'cancel' | 'amend';

/**
 * The accounting period-lock door, injected by callers from
 * AccountingPostingService.assertOriginalDocumentPeriodOpen so this
 * helper adds no purchases->accounting import edge.
 */
export type AssertOriginalPeriodOpen = (
  trx: Kysely<Database>,
  params: { tenantId: string; originalEntryDate: Date | string; accountIds: number[]; docLabel: string },
) => Promise<void>;

/** Movement types that consume received stock (verified against writers). */
export const PURCHASE_OUTBOUND_MOVEMENT_TYPES = [
  'sale',
  'sale_edit',
  'van_sale',
  'transfer_send',
  'transfer',
  'transfer_final_issue',
  'transfer_transit_out',
  'transfer_transit_loss',
  'van_load_out',
  'van_transfer_out',
  'van_swap_out',
  'manufacturing_consumption',
  'maintenance_consumption',
  'damaged',
  'adjust',
  'inventory_adjustment',
  'deduct',
] as const;

const INTAKE_MOVEMENT_TYPES = ['purchase', 'purchase_receipt', 'goods_receipt'];

async function tableExists(trx: Kysely<Database>, table: string): Promise<boolean> {
  const reg = await sql<{ reg: string | null }>`SELECT to_regclass(${table})::text AS reg`.execute(trx);
  return Boolean(reg.rows[0]?.reg);
}

function block(
  mode: PurchaseCancelAmendMode,
  suffix: string,
  message: string,
  statusCode = 422,
): PurchaseCancelAmendBlock {
  return { code: mode === 'amend' ? `PURCHASE_AMEND_${suffix}` : `PURCHASE_CANCEL_${suffix}`, message, statusCode };
}

/**
 * Assess the blocks for reversing a POSTED purchase. Returns the first
 * block found, or null when the reversal may proceed. Never mutates;
 * the period check takes the accounting advisory xact lock, so callers
 * run this inside their transaction (eligibility commits read-only).
 * `purchase` is the already-loaded (and, on write paths, row-locked)
 * purchases row.
 */
export async function assessPurchaseCancelAmendBlock(
  trx: Kysely<Database>,
  params: {
    tenantId: string;
    purchase: Record<string, unknown>;
    mode: PurchaseCancelAmendMode;
    assertPeriodOpen?: AssertOriginalPeriodOpen;
  },
): Promise<PurchaseCancelAmendBlock | null> {
  const { tenantId, purchase, mode } = params;
  const purchaseId = Number(purchase.id);
  const verb = mode === 'amend' ? 'التصحيح' : 'الإلغاء';

  // Existing blocks keep their codes/messages on the cancel path.
  if (await tableExists(trx, 'return_documents')) {
    const existingReturn = await trx
      .selectFrom('return_documents')
      .select('id')
      .where('return_type', '=', 'purchase')
      .where('invoice_id', '=', purchaseId)
      .where('tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirst();
    if (existingReturn) {
      return mode === 'amend'
        ? block(
            mode,
            'HAS_RETURNS',
            'لا يمكن التصحيح لوجود مرتجعات على الفاتورة؛ استخدم تسوية محاسبية أو أكمل المرتجعات',
          )
        : {
            code: 'PURCHASE_CANCEL_HAS_RETURNS',
            message: 'لا يمكن إلغاء فاتورة مشتريات لها مرتجعات؛ استخدم تسوية محاسبية',
            statusCode: 422,
          };
    }
  }
  if (purchase.landed_cost_applied_at || Number(purchase.landed_cost_total || 0) > 0) {
    return mode === 'amend'
      ? block(
          mode,
          'HAS_LANDED_COST',
          'لا يمكن التصحيح لوجود مصاريف شراء محملة على الفاتورة؛ يلزم مستند تصحيح أو مرتجع مشتريات',
        )
      : {
          code: 'PURCHASE_CANCEL_HAS_LANDED_COST',
          message: 'لا يمكن إلغاء فاتورة مشتريات عليها مصاريف شراء محملة؛ يلزم مستند تصحيح',
          statusCode: 422,
        };
  }

  // Settled money: paid_amount, settled allocations, paid schedules.
  const paidMessage =
    mode === 'amend'
      ? 'لا يمكن التصحيح لوجود سداد على الفاتورة؛ فك ربط السداد وتحويله دفعة تحت حساب المورد أولاً أو اعمل مرتجع مشتريات'
      : 'لا يمكن إلغاء فاتورة مشتريات عليها سداد؛ فك ربط السداد وتحويله دفعة تحت حساب المورد أولاً أو اعمل مرتجع مشتريات';
  if (purchase.payment_type === 'credit' && Number(purchase.paid_amount || 0) > 0.001) {
    return mode === 'amend'
      ? block(mode, 'HAS_PAYMENT', paidMessage)
      : {
          code: 'PURCHASE_CANCEL_PARTIALLY_PAID',
          message: 'لا يمكن إلغاء فاتورة مشتريات آجل مسددة جزئياً أو كلياً؛ يلزم مستند تصحيح',
          statusCode: 422,
        };
  }
  try {
    await assertPurchaseHasNoSettledAllocations(trx, tenantId, purchaseId);
  } catch (error) {
    if (error instanceof AppError && error.code === 'PURCHASE_HAS_SETTLED_PAYMENTS') {
      return mode === 'amend'
        ? block(mode, 'HAS_PAYMENT', paidMessage)
        : { code: 'PURCHASE_HAS_SETTLED_PAYMENTS', message: paidMessage, statusCode: 409 };
    }
    throw error;
  }
  if (await tableExists(trx, 'supplier_payment_schedules')) {
    const scheduled = await trx
      .selectFrom('supplier_payment_schedules')
      .select(sql<number>`coalesce(sum(paid_amount), 0)`.as('paid'))
      .where('purchase_id', '=', purchaseId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (Number(scheduled?.paid || 0) > 0.001) {
      return mode === 'amend'
        ? block(mode, 'HAS_PAYMENT', paidMessage)
        : {
            code: 'PURCHASE_CANCEL_SCHEDULE_HAS_PAYMENTS',
            message: 'فاتورة الشراء عليها أقساط مورد مسددة؛ لا يمكن عكسها بإلغاء مباشر',
            statusCode: 422,
          };
    }
  }

  // Cash paid from a drawer shift that has since closed: the money
  // cannot return to a closed shift's expected cash. Main-treasury and
  // legacy unlinked rows carry no shift and never block here.
  if (purchase.payment_type !== 'credit' && purchase.cash_source !== 'main_treasury') {
    if ((await tableExists(trx, 'treasury_transactions')) && (await tableExists(trx, 'cashier_shifts'))) {
      const paid = await sql<{ shift_id: string | null }>`
        select to_jsonb(tt)->>'cashier_shift_id' as shift_id
        from treasury_transactions tt
        where tt.tenant_id = ${tenantId} and tt.reference_type = 'purchase' and tt.reference_id = ${purchaseId}
          and tt.txn_type in ('purchase', 'purchase_edit_apply')
        order by tt.id desc
        limit 1
      `.execute(trx);
      const shiftId = Number(paid.rows[0]?.shift_id || 0);
      if (shiftId > 0) {
        const shift = await trx
          .selectFrom('cashier_shifts')
          .select('status')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', shiftId)
          .executeTakeFirst();
        if (!shift || shift.status !== 'open') {
          return block(
            mode,
            'SHIFT_CLOSED',
            `لا يمكن ${verb} لأن وردية الخزينة التي دفعت الفاتورة مقفولة؛ اعمل مرتجع مشتريات أو مستند تصحيح في الوردية الحالية`,
          );
        }
      }
    }
  }

  const items = await trx
    .selectFrom('purchase_items')
    .select(['product_id', sql<string | null>`to_jsonb(purchase_items)->>'location_id'`.as('item_location_id')])
    .where('purchase_id', '=', purchaseId)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  let productIds = [...new Set(items.map((item) => Number(item.product_id)).filter((id) => id > 0))];
  // Service lines never posted stock, so no outbound movement or count
  // can have consumed them.
  if (productIds.length && (await tableExists(trx, 'products'))) {
    const serviceRows = await trx
      .selectFrom('products')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', productIds)
      .where(sql<boolean>`to_jsonb(products)->>'item_type' = 'service'`)
      .execute();
    const serviceIds = new Set(serviceRows.map((row) => Number(row.id)));
    productIds = productIds.filter((id) => !serviceIds.has(id));
  }
  const purchaseLocationId = purchase.location_id == null ? null : Number(purchase.location_id);
  const itemLocations = new Map<number, Array<number | null>>();
  for (const item of items) {
    const productId = Number(item.product_id);
    if (!(productId > 0)) continue;
    const loc = item.item_location_id == null ? purchaseLocationId : Number(item.item_location_id);
    itemLocations.set(productId, [...(itemLocations.get(productId) || []), loc]);
  }
  const locationMatches = (productId: number, movementLocationId: number | null): boolean => {
    if (movementLocationId == null) return true;
    const locations = itemLocations.get(productId) || [purchaseLocationId];
    return locations.some((loc) => loc == null || loc === movementLocationId);
  };

  // Goods already sold/transferred/consumed after this receipt.
  if (productIds.length && (await tableExists(trx, 'stock_movements'))) {
    const intake = await trx
      .selectFrom('stock_movements')
      .select(sql<number | null>`max(id)`.as('max_id'))
      .where('tenant_id', '=', tenantId)
      .where('reference_type', '=', 'purchase')
      .where('reference_id', '=', purchaseId)
      .where('movement_type', 'in', INTAKE_MOVEMENT_TYPES)
      .executeTakeFirst();
    const intakeMaxId = intake?.max_id == null ? null : Number(intake.max_id);
    let query = trx
      .selectFrom('stock_movements')
      .select(['id', 'product_id', 'location_id'])
      .where('tenant_id', '=', tenantId)
      .where('product_id', 'in', productIds)
      .where('qty', '<', 0)
      .where('movement_type', 'in', [...PURCHASE_OUTBOUND_MOVEMENT_TYPES])
      .where((eb) =>
        eb.or([
          eb('reference_type', 'is', null),
          eb('reference_type', '!=', 'purchase'),
          eb('reference_id', 'is', null),
          eb('reference_id', '!=', purchaseId),
        ]),
      );
    if (intakeMaxId != null) {
      query = query.where('id', '>', intakeMaxId);
    } else if (purchase.created_at) {
      // No intake movement recorded (legacy): fall back to time, when
      // the column exists in this schema.
      const hasCreatedAt = await sql<{ ok: boolean }>`
        select exists (
          select 1 from information_schema.columns
          where table_name = 'stock_movements' and column_name = 'created_at'
        ) as ok
      `.execute(trx);
      if (hasCreatedAt.rows[0]?.ok) {
        query = query.where('created_at', '>', purchase.created_at as Date);
      } else {
        query = query.where(sql<boolean>`false`);
      }
    }
    const outbound = await query.limit(200).execute();
    const consumed = outbound.some((row) =>
      locationMatches(Number(row.product_id), row.location_id == null ? null : Number(row.location_id)),
    );
    if (consumed) {
      return block(
        mode,
        'GOODS_CONSUMED',
        `لا يمكن ${verb} لوجود حركة بيع أو تحويل على أصناف الفاتورة؛ اعمل مرتجع مشتريات للكمية المتاحة أو إشعار تسوية`,
      );
    }
  }

  // A posted stock count after the receipt froze these balances.
  if (
    productIds.length &&
    purchase.created_at &&
    (await tableExists(trx, 'stock_count_sessions')) &&
    (await tableExists(trx, 'stock_count_items'))
  ) {
    const counted = await sql<{ product_id: string; location_id: string | null }>`
      select sci.product_id::text as product_id, scs.location_id::text as location_id
      from stock_count_items sci
      join stock_count_sessions scs
        on scs.id = sci.session_id and scs.tenant_id = sci.tenant_id
      where sci.tenant_id = ${tenantId}
        and sci.product_id in (${sql.join(productIds)})
        and scs.status = 'posted'
        and coalesce(sci.posted_at, scs.posted_at) > ${purchase.created_at as Date}
      limit 200
    `.execute(trx);
    const hit = counted.rows.some((row) =>
      locationMatches(Number(row.product_id), row.location_id == null ? null : Number(row.location_id)),
    );
    if (hit) {
      return block(
        mode,
        'STOCK_COUNT_POSTED',
        `لا يمكن ${verb} لوجود جرد مخزني معتمد بعد الفاتورة؛ اعمل مستند تصحيح بتاريخ جديد أو مرتجع مشتريات`,
      );
    }
  }

  // Original accounting/tax period must still be open. Checked last:
  // it takes the accounting advisory lock, and the operational reasons
  // above are the more actionable refusal when both apply.
  const periodBlock = await assessPeriodBlock(trx, tenantId, purchase, mode, params.assertPeriodOpen);
  if (periodBlock) return periodBlock;

  return null;
}

async function assessPeriodBlock(
  trx: Kysely<Database>,
  tenantId: string,
  purchase: Record<string, unknown>,
  mode: PurchaseCancelAmendMode,
  assertPeriodOpen?: AssertOriginalPeriodOpen,
): Promise<PurchaseCancelAmendBlock | null> {
  const purchaseId = Number(purchase.id);
  const message =
    mode === 'amend'
      ? 'لا يمكن التصحيح لأن الفترة المحاسبية مقفولة؛ استخدم مرتجع مشتريات أو إشعار تسوية في الفترة المفتوحة'
      : 'لا يمكن الإلغاء لأن الفترة المحاسبية مقفولة؛ استخدم مرتجع مشتريات أو إشعار تسوية في الفترة المفتوحة';

  let entryDate: Date | string | null = (purchase.created_at as Date | string | undefined) || null;
  let accountIds: number[] = [];
  if (await tableExists(trx, 'journal_entries')) {
    const journal = await trx
      .selectFrom('journal_entries')
      .select(['id', 'entry_date'])
      .where('tenant_id', '=', tenantId)
      .where('source_type', '=', 'purchase')
      .where('source_id', '=', purchaseId)
      .where('status', '=', 'posted')
      .orderBy('id', 'asc')
      .executeTakeFirst();
    if (journal) {
      entryDate = journal.entry_date as Date | string;
      if (await tableExists(trx, 'journal_entry_lines')) {
        const lines = await trx
          .selectFrom('journal_entry_lines')
          .select('account_id')
          .where('tenant_id', '=', tenantId)
          .where('journal_entry_id', '=', Number(journal.id))
          .execute();
        accountIds = [...new Set(lines.map((line) => Number(line.account_id)).filter((id) => id > 0))];
      }
    }
  }
  if (!entryDate) return null;

  // A closed/archived fiscal year covering the document date blocks
  // even when no lock date was stamped.
  if (await tableExists(trx, 'accounting_fiscal_years')) {
    const closedYear = await trx
      .selectFrom('accounting_fiscal_years')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('status', 'in', ['closed', 'archived'])
      .where(sql<boolean>`start_date <= ${entryDate}::date`)
      .where(sql<boolean>`end_date >= ${entryDate}::date`)
      .executeTakeFirst();
    if (closedYear) return block(mode, 'PERIOD_CLOSED', message);
  }

  if (!assertPeriodOpen || !(await tableExists(trx, 'accounting_settings'))) return null;
  try {
    await assertPeriodOpen(trx, {
      tenantId,
      originalEntryDate: entryDate,
      accountIds,
      docLabel: `فاتورة الشراء #${purchaseId}`,
    });
  } catch (error) {
    if (
      error instanceof AppError &&
      ['ACCOUNTING_PERIOD_LOCKED', 'ACCOUNTING_PERIOD_LOCKED_OPERATIONAL', 'ACCOUNTING_TAX_PERIOD_LOCKED'].includes(
        error.code,
      )
    ) {
      return block(mode, 'PERIOD_CLOSED', message);
    }
    throw error;
  }
  return null;
}

/** Throwing form for the write paths. */
export async function assertPurchaseCancelAmendAllowed(
  trx: Kysely<Database>,
  params: {
    tenantId: string;
    purchase: Record<string, unknown>;
    mode: PurchaseCancelAmendMode;
    assertPeriodOpen?: AssertOriginalPeriodOpen;
  },
): Promise<void> {
  const found = await assessPurchaseCancelAmendBlock(trx, params);
  if (found) throw new AppError(found.message, found.code, found.statusCode);
}
