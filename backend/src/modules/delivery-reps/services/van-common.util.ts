import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { recordStockMovement } from '../../../common/utils/stock-movement-writer';
import {
  tenantBaseCurrency,
  currencyMoneyDigits,
  roundMoney,
  type MoneyDigits,
} from '../../accounting/accounting-door';

export { roundMoney, type MoneyDigits };
import { formatLocalCalendarDay } from '../../../common/utils/tenant-timezone.util';
import { AppError } from '../../../common/errors/app-error';
export { generateDailySequenceNumber } from '../../../common/utils/daily-sequence.util';

export const FLEET_VEHICLE_STATUSES = ['available', 'assigned', 'maintenance', 'retired'] as const;

export type FleetVehicleStatus = (typeof FLEET_VEHICLE_STATUSES)[number];

/**
 * Single source of truth for a fleet vehicle's assignment state.
 *
 * `status` and `assigned_rep_id` used to be independent columns and
 * the vehicle form's status won: create/update re-applied the caller
 * status after the rep assignment, so a vehicle with a rep could sit
 * at "available" while the KPI counted it assigned and the drivers
 * dialog (shift rows only) claimed no driver was assigned at all.
 *
 * The rule: the assignment states are DERIVED from assigned_rep_id —
 * a rep means 'assigned', no rep means 'available' — and a caller
 * 'available'/'assigned' is ignored. 'maintenance' and 'retired' are
 * explicit lifecycle states: an explicit request enters them, and a
 * rep change with no requested status leaves them alone; completing
 * maintenance (requesting 'available'/'assigned') falls through to
 * the derivation, so the vehicle returns to the state its rep
 * assignment implies.
 */
export function deriveFleetVehicleStatus(
  assignedRepId: number | null | undefined,
  requestedStatus?: string | null,
  currentStatus?: string | null,
): FleetVehicleStatus {
  if (requestedStatus === 'maintenance' || requestedStatus === 'retired') return requestedStatus;
  if (!requestedStatus && (currentStatus === 'maintenance' || currentStatus === 'retired')) return currentStatus;
  return assignedRepId ? 'assigned' : 'available';
}

/**
 * Matches the ascending-productId lock order the rest of the codebase uses (sales-write.service.ts,
 * reserveLocationStock) — applyStockDelta locks products then product_location_stock per item, so two
 * concurrent trips touching the same products in a different order can deadlock otherwise.
 */
export function sortItemsByProductId<T extends { productId: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => Number(a.productId) - Number(b.productId));
}

export async function resolveVanBookDigits(db: Kysely<Database>, tenantId: string): Promise<MoneyDigits> {
  return currencyMoneyDigits(await tenantBaseCurrency(db, tenantId));
}

export interface MoveVanStockParams {
  productId: number;
  delta: number;
  locationId: number;
  branchId?: number | null;
  tenantId: string;
  accountId: string;
  userId?: number | null;
  movementType: string;
  note: string;
  referenceType: string;
  referenceId: number;
  skipGlobalUpdate: boolean;
  unitCost?: number;
}

/**
 * Single entry point for every van stock movement.
 * Phase 1 eval P3 (INV-PHASE1-EVAL-P3-VAN-WRITER): routes through the
 * unified writer (recordStockMovement), which runs the ledger call
 * (applyStockDelta — the canonical lock order, products before
 * product_location_stock) and writes the row from the returned
 * before/after. The total now books at book digits via the writer's
 * roundMoney(|delta| * unitCost, moneyDigits) instead of the old
 * four-decimal fixed-point spelling; moneyDigits resolves here with
 * the P2 pattern the van slices already use.
 */
export async function moveVanStock(
  trx: Kysely<Database>,
  params: MoveVanStockParams,
): Promise<{ scopeBefore: number; scopeAfter: number; globalBefore: number; globalAfter: number }> {
  const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, params.tenantId));
  const change = await recordStockMovement(trx, {
    productId: params.productId,
    delta: params.delta,
    branchId: params.branchId ?? null,
    locationId: params.locationId,
    tenantId: params.tenantId,
    accountId: params.accountId,
    skipGlobalUpdate: params.skipGlobalUpdate,
    // A van movement touches exactly the named location row: it never
    // auto-drains the unassigned pool into the source/van location.
    disableAutoDrain: true,
    errorCode: 'INSUFFICIENT_VAN_STOCK',
    errorMessage: 'رصيد غير كافٍ لتنفيذ حركة سيارة التوزيع',
    movementType: params.movementType,
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    reason: params.movementType,
    note: params.note,
    unitCost: params.unitCost ?? 0,
    createdBy: params.userId ?? null,
    moneyDigits,
  });

  return {
    scopeBefore: change.scopeBefore,
    scopeAfter: change.scopeAfter,
    globalBefore: change.globalBefore,
    globalAfter: change.globalAfter,
  };
}

/**
 * Ensures the delivery rep has an assigned mobile warehouse (stock_location) of type van_stock.
 */
export async function getOrCreateVanLocation(
  db: Kysely<Database>,
  repId: number,
  tenantId: string,
  accountId: string,
): Promise<{ id: number; name: string }> {
  const anyDb = db;
  const rep = await anyDb
    .selectFrom('delivery_representatives')
    .select(['id', 'name', 'van_location_id', 'vehicle_plate'])
    .where('id', '=', repId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();

  if (!rep) {
    throw new AppError('المندوب غير مسجل في النظام', 'REP_NOT_FOUND', 404);
  }

  if (rep.van_location_id) {
    const loc = await anyDb
      .selectFrom('stock_locations')
      .select(['id', 'name'])
      .where('id', '=', Number(rep.van_location_id))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (loc) {
      return { id: Number(loc.id), name: loc.name || `سيارة ${rep.name}` };
    }
  }

  // Get default branch
  const branch = await anyDb
    .selectFrom('branches')
    .select(['id'])
    .where('tenant_id', '=', tenantId)
    .where('is_active', '=', true)
    .orderBy('id', 'asc')
    .executeTakeFirst();

  const branchId = branch?.id ? Number(branch.id) : null;
  const locationName = `سيارة مندوب: ${rep.name}${rep.vehicle_plate ? ` (${rep.vehicle_plate})` : ''}`;
  const locationCode = `VAN_${rep.id}`;

  const inserted = await anyDb
    .insertInto('stock_locations')
    .values({
      name: locationName,
      code: locationCode,
      branch_id: branchId,
      location_type: 'van_stock',
      is_active: true,
      tenant_id: tenantId,
      account_id: accountId,
    })
    .returning(['id', 'name'])
    .executeTakeFirstOrThrow();

  await anyDb
    .updateTable('delivery_representatives')
    .set({
      van_location_id: Number(inserted.id),
      is_van_rep: true,
      updated_at: sql`NOW()`,
    })
    .where('id', '=', repId)
    .where('tenant_id', '=', tenantId)
    .execute();

  return { id: Number(inserted.id), name: inserted.name || locationName };
}

export interface RepWarehouseScope {
  /** Operational warehouses the rep has actually loaded from (trip sources + requisition sources). */
  sourceWarehouseIds: Set<number>;
  /** The rep's most recent load source, for defaulting a driver read to his own scope. */
  mostRecentSourceWarehouseId: number | null;
  /** The rep's own van_stock location (his van stock, never a load source). */
  vanLocationId: number | null;
  /** True once any load history exists; false for a brand-new rep with no trips/requisitions yet. */
  hasLoadHistory: boolean;
}

/**
 * INV-REP-SCOPED-DRIVER-READS (M19/D10): the warehouses a driver may
 * read stock from. There is NO rep<->warehouse assignment anywhere in
 * the schema — submitLoadRequisition accepts any operational warehouse
 * as a load source — so the scope is EVIDENCE, not assignment: the
 * source warehouses of the rep's own trips and load requisitions, plus
 * his own van_stock location. A rep with no load history yet has no
 * evidence to restrict him to, so callers fall back to the full
 * operational list for him (bootstrap); without that fallback his very
 * first load requisition could name no source warehouse at all. Once
 * his first trip/requisition exists the scope closes to his own
 * sources automatically.
 */
export async function listRepUsableWarehouseScope(
  anyDb: any,
  tenantId: string,
  repId: number,
): Promise<RepWarehouseScope> {
  const rep = await anyDb
    .selectFrom('delivery_representatives')
    .select(['van_location_id'])
    .where('id', '=', repId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  const vanLocationId = rep?.van_location_id ? Number(rep.van_location_id) : null;

  const [tripSources, reqSources] = await Promise.all([
    anyDb
      .selectFrom('van_sales_trips')
      .select('source_warehouse_id')
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .where('source_warehouse_id', 'is not', null)
      .orderBy('id', 'desc')
      .execute(),
    anyDb
      .selectFrom('van_load_requisitions')
      .select('source_warehouse_id')
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .where('source_warehouse_id', 'is not', null)
      .orderBy('id', 'desc')
      .execute(),
  ]);
  const sourceWarehouseIds = new Set<number>();
  for (const row of [...(tripSources || []), ...(reqSources || [])]) {
    const id = Number(row.source_warehouse_id);
    if (Number.isInteger(id) && id > 0) sourceWarehouseIds.add(id);
  }
  const mostRecentRow = (tripSources || [])[0] || (reqSources || [])[0];
  const mostRecentSourceWarehouseId = mostRecentRow?.source_warehouse_id
    ? Number(mostRecentRow.source_warehouse_id)
    : null;
  return {
    sourceWarehouseIds,
    mostRecentSourceWarehouseId,
    vanLocationId,
    hasLoadHistory: sourceWarehouseIds.size > 0,
  };
}

/**
 * INV-REP-SCOPED-DRIVER-READS (M19/D10): refuses an explicitly
 * requested warehouse outside the rep's own scope with a specific
 * error naming the problem (existing 403 style). A rep with no load
 * history yet is not refused — see listRepUsableWarehouseScope.
 */
export function assertWarehouseInRepScope(scope: RepWarehouseScope, warehouseId: number): void {
  if (!scope.hasLoadHistory) return;
  if (scope.sourceWarehouseIds.has(warehouseId)) return;
  if (scope.vanLocationId !== null && scope.vanLocationId === warehouseId) return;
  throw new AppError(
    'هذا المستودع ليس من المستودعات التي تحمل منها، لا يمكنك الاطلاع على مخزونه',
    'REP_WAREHOUSE_NOT_USABLE',
    403,
  );
}

export async function getMonthlyOfficialHolidayDates(
  anyDb: any,
  tenantId: string,
  startOfMonth: Date,
  endOfMonth: Date,
): Promise<string[]> {
  try {
    // Month bounds arrive as host-local Dates (new Date(y, m, 1) /
    // new Date(y, m, 0, 23, 59, 59)) and holiday rows are STORED pg
    // DATEs (node-postgres local-midnight Dates): every key here
    // comes from the host-local calendar parts. The UTC slice
    // rendered the previous day on any host east of UTC, so each
    // holiday landed in the set a day early -- the wrong day was
    // excluded from rep working-day counts.
    const startStr = formatLocalCalendarDay(startOfMonth);
    const endStr = formatLocalCalendarDay(endOfMonth);
    const rows = await anyDb
      .selectFrom('hr_holidays')
      .select(['start_date', 'end_date'])
      .where('tenant_id', '=', tenantId)
      .where('end_date', '>=', startStr)
      .where('start_date', '<=', endStr)
      .execute();

    const datesSet = new Set<string>();
    for (const row of rows || []) {
      if (!row.start_date || !row.end_date) continue;
      const cur = new Date(row.start_date);
      const end = new Date(row.end_date);
      while (cur <= end) {
        const dStr = formatLocalCalendarDay(cur);
        if (dStr >= startStr && dStr <= endStr) {
          datesSet.add(dStr);
        }
        cur.setDate(cur.getDate() + 1);
      }
    }
    return Array.from(datesSet);
  } catch {
    return [];
  }
}

import {
  aggregateCustomerBalancesByRep,
  CustomerRepBalanceBreakdown,
  CustomerRepLedgerEntryInput,
} from '../rep-target.engine';

/**
 * Format customer code consistently as C-XXXX (e.g. C-0001, C-04185).
 * Never uses '#' and ensures minimum 4 digits.
 */
export function formatCustomerCode(id: number | string): string {
  const num = Number(id);
  if (isNaN(num) || num <= 0) return `C-${String(id).replace(/\D/g, '') || '0001'}`;
  return `C-${String(num).padStart(4, '0')}`;
}

/**
 * INV-CUSTOMER-CODE-HONORED-ON-CREATE (supervisor-sweep bug 7, live trial
 * emad 2026-12-02): a code typed on create is the customer's code and is
 * shown verbatim everywhere — the old code mangled any typed code into
 * C-<trailing digits> ("CUST-TEST-99" -> "C-0099"), so the shop code the
 * supervisor typed never survived to any screen. Only a missing/blank
 * code falls back to the generated C-<id>.
 */
export function normalizeCustomerCode(code: string | undefined | null, fallbackId: number | string): string {
  if (code && typeof code === 'string' && code.trim()) {
    return code.trim().replace(/^#/, '');
  }
  return formatCustomerCode(fallbackId);
}

/**
 * Computes per-customer per-rep isolated balance breakdowns from `customer_ledger`
 * joined with `van_sales_trips`, `sales`, `van_field_returns`, and `delivery_representatives`.
 */
export async function getCustomerRepBalancesMap(
  anyDb: any,
  tenantId: string,
  options: {
    customerIds?: number[];
    customerTotalBalances?: Record<number, number>;
    // REQUIRED (INV-REP-COMMISSION-DIGITS): balances are money, so the
    // aggregation must round at the tenant's book digits, never at an
    // assumed 2 decimals. Callers derive it from the tenant's base
    // currency and reuse the same value for the isolated-balance
    // calls that read this map.
    moneyDigits: MoneyDigits;
  },
): Promise<Map<number, CustomerRepBalanceBreakdown>> {
  const customerIds = (options?.customerIds || []).filter((id) => Number.isInteger(Number(id)) && Number(id) > 0);
  if (options?.customerIds && customerIds.length === 0) {
    return aggregateCustomerBalancesByRep([], options?.customerTotalBalances, options.moneyDigits);
  }

  const repIdExpr = sql<
    number | null
  >`COALESCE(vt.rep_id, s.delivery_rep_id, vfr.rep_id, rds.delivery_rep_id, cp.rep_id)`;

  let query = anyDb
    .selectFrom('customer_ledger as cl')
    .leftJoin('van_sales_trips as vt', (join: any) =>
      join.onRef('vt.id', '=', 'cl.van_trip_id').onRef('vt.tenant_id', '=', 'cl.tenant_id'),
    )
    .leftJoin('sales as s', (join: any) =>
      join
        .onRef('s.id', '=', 'cl.reference_id')
        .onRef('s.tenant_id', '=', 'cl.tenant_id')
        .on('cl.reference_type', '=', 'sale'),
    )
    .leftJoin('van_field_returns as vfr', (join: any) =>
      join
        .onRef('vfr.id', '=', 'cl.reference_id')
        .onRef('vfr.tenant_id', '=', 'cl.tenant_id')
        .on('cl.reference_type', '=', 'van_field_return'),
    )
    // Older office returns and receipts carry no van_trip_id: resolve the rep
    // at read time. Every join is on a primary key, so no row is duplicated.
    .leftJoin('return_documents as rd', (join: any) =>
      join
        .onRef('rd.id', '=', 'cl.reference_id')
        .onRef('rd.tenant_id', '=', 'cl.tenant_id')
        .on('cl.reference_type', '=', 'return_document')
        .on('rd.return_type', '=', 'sale'),
    )
    .leftJoin('sales as rds', (join: any) =>
      join.onRef('rds.id', '=', 'rd.invoice_id').onRef('rds.tenant_id', '=', 'rd.tenant_id'),
    )
    .leftJoin('customer_payments as cp', (join: any) =>
      join
        .onRef('cp.id', '=', 'cl.reference_id')
        .onRef('cp.tenant_id', '=', 'cl.tenant_id')
        .on('cl.reference_type', '=', 'customer_payment'),
    )
    .leftJoin('delivery_representatives as dr', (join: any) =>
      join.on('dr.id', '=', repIdExpr).onRef('dr.tenant_id', '=', 'cl.tenant_id'),
    )
    .select([
      'cl.customer_id',
      repIdExpr.as('rep_id'),
      'dr.name as rep_name',
      sql<number>`COALESCE(SUM(CASE WHEN cl.amount > 0 THEN cl.amount ELSE 0 END), 0)`.as('total_debit'),
      sql<number>`COALESCE(SUM(CASE WHEN cl.amount < 0 THEN cl.amount ELSE 0 END), 0)`.as('total_credit_neg'),
    ])
    .where('cl.tenant_id', '=', tenantId)
    .groupBy(['cl.customer_id', repIdExpr, 'dr.name']);

  if (customerIds.length > 0) {
    query = query.where('cl.customer_id', 'in', customerIds);
  }

  const rows = await query.execute();
  const entries: CustomerRepLedgerEntryInput[] = [];

  for (const r of rows || []) {
    const cid = Number(r.customer_id);
    const repId = r.rep_id !== null && r.rep_id !== undefined ? Number(r.rep_id) : null;
    const repName = r.rep_name ? String(r.rep_name) : null;
    const debit = Number(r.total_debit || 0);
    const creditNeg = Number(r.total_credit_neg || 0);
    if (debit !== 0) {
      entries.push({ customerId: cid, repId, repName, amount: debit });
    }
    if (creditNeg !== 0) {
      entries.push({ customerId: cid, repId, repName, amount: creditNeg });
    }
  }

  return aggregateCustomerBalancesByRep(entries, options?.customerTotalBalances, options.moneyDigits);
}

/**
 * Field-collection twin scope (INV-FIELD-COLLECTION-TWIN-SCOPE): the
 * columns that identify one field collection on customer_payments.
 * The pre-0268 rapid-fire backstop matched customer + amount only, so
 * a second legitimate collection — another trip, another rep, another
 * channel — inside 4 seconds was swallowed and reported as the first.
 * The scope narrows the match to the same trip, rep, and channel, and
 * carries the client transaction id in its own column (migration
 * 2040000000268) instead of only inside the free-text note tag.
 *
 * Channel mapping: the collection payload vocabulary
 * (cash/instapay/vodafone_cash/bank_transfer) is mapped onto the
 * customer_payments.payment_channel check constraint
 * (cash/bank/card/wallet/instapay, migration 0251). An omitted method
 * is cash, matching the collection posting's own default
 * (paymentMethod || 'cash').
 */
export type FieldCollectionChannel = 'cash' | 'bank' | 'wallet' | 'instapay';

export function resolveFieldCollectionChannel(
  paymentMethod?: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer' | string,
): FieldCollectionChannel {
  if (paymentMethod === 'instapay') return 'instapay';
  if (paymentMethod === 'vodafone_cash') return 'wallet';
  if (paymentMethod === 'bank_transfer') return 'bank';
  return 'cash';
}

export function fieldCollectionPaymentScope(input: {
  tripId: number;
  repId: number;
  paymentMethod?: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer' | string;
  clientTxId?: string;
}): {
  van_trip_id: number;
  rep_id: number;
  client_tx_id: string | null;
  payment_channel: FieldCollectionChannel;
} {
  return {
    van_trip_id: input.tripId,
    rep_id: input.repId,
    client_tx_id: input.clientTxId ?? null,
    payment_channel: resolveFieldCollectionChannel(input.paymentMethod),
  };
}

/**
 * M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): the rep's linked login
 * user id, resolved exactly as verifySupervisorPin / the M5 waiver
 * gate resolve it (delivery_representatives.phone matched against
 * users.phone or users.username). Null when the rep has no linked
 * login — the rep can then never be the audit actor, so the audit
 * row records created_by null and names the rep in its details
 * instead of borrowing another user's id. Call with the pool handle
 * BEFORE a transaction opens, or with the transaction handle from
 * inside it — never the pool handle from inside an open transaction
 * (PGlite single connection deadlocks; the P2 pattern).
 */
export async function resolveRepLinkedUserId(
  dbConn: any,
  tenantId: string,
  repId: number | null,
): Promise<number | null> {
  if (!repId || Number(repId) <= 0) return null;
  const repRow = await dbConn
    .selectFrom('delivery_representatives')
    .select(['phone'])
    .where('id', '=', Number(repId))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!repRow?.phone) return null;
  const { phoneIdentifiersMatch } = await import('../../../common/utils/rep-linked-user.util');
  const tenantUsers = await dbConn.selectFrom('users').selectAll().where('tenant_id', '=', tenantId).execute();
  const repUser = (tenantUsers || []).find(
    (u: any) => phoneIdentifiersMatch(u.phone, repRow.phone) || phoneIdentifiersMatch(u.username, repRow.phone),
  );
  return repUser ? Number(repUser.id) : null;
}

export interface VanMoneyAuditActor {
  /** The identified human behind the action, or null when there is none — never 0. */
  userId: number | null;
  /** Display name of the rep, for the audit details text. */
  repName: string;
}

/**
 * M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): who a van money
 * action's audit row names. Precedence: an explicit human caller
 * (admin session / account-mode supervisor approval) wins; else the
 * acting rep's linked login; else null — the row still names the rep
 * in its details text. The tenant's first active user is NEVER the
 * fallback here: he did not take the action.
 */
export async function resolveVanMoneyAuditActor(
  dbConn: any,
  tenantId: string,
  repId: number,
  explicitUserId?: number | null,
): Promise<VanMoneyAuditActor> {
  const repRow = await dbConn
    .selectFrom('delivery_representatives')
    .select(['name', 'phone'])
    .where('id', '=', Number(repId))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  const repName = repRow?.name ? String(repRow.name).trim() : `مندوب #${Number(repId)}`;
  if (explicitUserId && Number(explicitUserId) > 0) {
    return { userId: Number(explicitUserId), repName };
  }
  let linkedUserId: number | null = null;
  if (repRow?.phone) {
    const repUser = await dbConn
      .selectFrom('users')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`(phone = ${String(repRow.phone)} or username = ${String(repRow.phone)})`)
      .executeTakeFirst();
    linkedUserId = repUser ? Number(repUser.id) : null;
  }
  return { userId: linkedUserId, repName };
}
