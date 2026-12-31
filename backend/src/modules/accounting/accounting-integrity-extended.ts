import type { RawBuilder } from 'kysely';
import { Kysely, sql } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { notInLaterShiftWindow, shiftDrawerTreasuryRows } from '../../common/utils/shift-drawer-sql.util';

export type IntegrityCheckRunner = (code: string, query: RawBuilder<unknown>) => Promise<void>;

interface ExtendedSchemaCapabilities {
  hasStockMovements: boolean;
  hasProductLocationStock: boolean;
  hasProductReservedQty: boolean;
  hasLocationReservedQty: boolean;
  hasTreasuryTransactions: boolean;
  hasTreasuryTransfers: boolean;
  hasCashierShifts: boolean;
  hasSalePayments: boolean;
  hasReturnDocuments: boolean;
  hasServices: boolean;
  hasExpenses: boolean;
  hasSupplierPayments: boolean;
  hasCustomerPayments: boolean;
  hasSaleItemLineTotal: boolean;
  hasIsCashBank: boolean;
  hasTreasuryChartAccount: boolean;
}

const EMPTY_CHECK_QUERY = sql`SELECT 1 WHERE FALSE`;

// Rounding slack for document header-vs-lines total reconciliation (strictly <= 0.02).
const DOCUMENT_LINES_TOTAL_TOLERANCE = 0.02;

async function probeExtendedSchema(db: Kysely<Database>): Promise<ExtendedSchemaCapabilities> {
  const result = await sql<{
    has_stock_movements: boolean;
    has_product_location_stock: boolean;
    has_product_reserved_qty: boolean;
    has_location_reserved_qty: boolean;
    has_treasury_transactions: boolean;
    has_treasury_transfers: boolean;
    has_cashier_shifts: boolean;
    has_sale_payments: boolean;
    has_return_documents: boolean;
    has_services: boolean;
    has_expenses: boolean;
    has_supplier_payments: boolean;
    has_customer_payments: boolean;
    has_sale_item_line_total: boolean;
    has_is_cash_bank: boolean;
    has_treasury_chart_account: boolean;
  }>`
    SELECT
      to_regclass('stock_movements') IS NOT NULL AS has_stock_movements,
      to_regclass('product_location_stock') IS NOT NULL AS has_product_location_stock,
      EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'products'
          AND column_name = 'reserved_qty'
      ) AS has_product_reserved_qty,
      EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'product_location_stock'
          AND column_name = 'reserved_qty'
      ) AS has_location_reserved_qty,
      to_regclass('treasury_transactions') IS NOT NULL AS has_treasury_transactions,
      to_regclass('treasury_transfers') IS NOT NULL AS has_treasury_transfers,
      to_regclass('cashier_shifts') IS NOT NULL AS has_cashier_shifts,
      to_regclass('sale_payments') IS NOT NULL AS has_sale_payments,
      to_regclass('return_documents') IS NOT NULL AS has_return_documents,
      to_regclass('services') IS NOT NULL AS has_services,
      to_regclass('expenses') IS NOT NULL AS has_expenses,
      to_regclass('supplier_payments') IS NOT NULL AS has_supplier_payments,
      to_regclass('customer_payments') IS NOT NULL AS has_customer_payments,
      EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'sale_items'
          AND column_name = 'line_total'
      ) AS has_sale_item_line_total,
      EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'accounting_accounts'
          AND column_name = 'is_cash_bank'
      ) AS has_is_cash_bank,
      EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'treasury_transactions'
          AND column_name = 'chart_account_id'
      ) AS has_treasury_chart_account
  `.execute(db);

  const row = result.rows[0];
  return {
    hasStockMovements: Boolean(row?.has_stock_movements),
    hasProductLocationStock: Boolean(row?.has_product_location_stock),
    hasProductReservedQty: Boolean(row?.has_product_reserved_qty),
    hasLocationReservedQty: Boolean(row?.has_location_reserved_qty),
    hasTreasuryTransactions: Boolean(row?.has_treasury_transactions),
    hasTreasuryTransfers: Boolean(row?.has_treasury_transfers),
    hasCashierShifts: Boolean(row?.has_cashier_shifts),
    hasSalePayments: Boolean(row?.has_sale_payments),
    hasReturnDocuments: Boolean(row?.has_return_documents),
    hasServices: Boolean(row?.has_services),
    hasExpenses: Boolean(row?.has_expenses),
    hasSupplierPayments: Boolean(row?.has_supplier_payments),
    hasCustomerPayments: Boolean(row?.has_customer_payments),
    hasSaleItemLineTotal: Boolean(row?.has_sale_item_line_total),
    hasIsCashBank: Boolean(row?.has_is_cash_bank),
    hasTreasuryChartAccount: Boolean(row?.has_treasury_chart_account),
  };
}

function buildStockMovementsLedgerQuery(tenantId: string): RawBuilder<unknown> {
  // Every stock_movements.qty row stores a signed quantity delta (+ incoming,
  // - outgoing). Inter-location transfers write matching negative/positive legs
  // that net to 0 globally; only 'stock_assign' links already-counted floating
  // stock to a location with skipGlobalUpdate=true and a single +qty movement.
  return sql`
    WITH ledger AS (
      SELECT
        m.product_id,
        COALESCE(SUM(m.qty), 0) AS ledger_qty
      FROM stock_movements m
      WHERE m.tenant_id = ${tenantId}
        AND m.product_id IS NOT NULL
        AND COALESCE(m.movement_type, '') <> 'stock_assign'
      GROUP BY m.product_id
    )
    SELECT
      p.id AS product_id,
      COALESCE(p.stock_qty, 0) AS stock_qty,
      COALESCE(l.ledger_qty, 0) AS ledger_qty,
      COALESCE(p.stock_qty, 0) - COALESCE(l.ledger_qty, 0) AS drift
    FROM products p
    LEFT JOIN ledger l ON l.product_id = p.id
    WHERE p.tenant_id = ${tenantId}
      AND ABS(COALESCE(p.stock_qty, 0) - COALESCE(l.ledger_qty, 0)) > 0.0005
    UNION ALL
    SELECT
      l.product_id AS product_id,
      0::numeric AS stock_qty,
      l.ledger_qty AS ledger_qty,
      -l.ledger_qty AS drift
    FROM ledger l
    LEFT JOIN products p ON p.id = l.product_id AND p.tenant_id = ${tenantId}
    WHERE p.id IS NULL
      AND ABS(l.ledger_qty) > 0.0005
  `;
}

function buildTreasuryGlReconciliationQuery(
  tenantId: string,
  tolerance: number,
  caps: ExtendedSchemaCapabilities,
): RawBuilder<unknown> {
  // Core Pack 4 Axis 2: the treasury subledger is matched to the GL
  // SEPARATELY per cash/bank account — drawer cash (settings cash
  // account, else 1110), safe (1111), and bank (settings bank
  // account, else 1120) — never as one blended cash aggregate, so a
  // drawer shortage can no longer hide inside a safe/bank surplus.
  // Treasury rows attribute by chart_account_id (mandatory on new
  // writes, migration 0368); legacy rows without it fall back to
  // their stored payment_channel (cash -> drawer, non-cash -> bank).
  // Rows with neither stay unattributed rather than guessed.
  // Safe drop/replenishment rows are single drawer-charted rows, so
  // the safe account's subledger side is their mirror (-amount).
  // Transfer legs keep their dedicated 1:1 GL parity branches below.
  // Bank GL excludes POS sale sources: non-cash POS sales post to
  // bank GL without a treasury row by design.
  const chartExpr = caps.hasTreasuryChartAccount ? sql`(to_jsonb(tt)->>'chart_account_id')::bigint` : sql`NULL::bigint`;

  const drawerCashAccountPredicate = sql`(a.id = s.cash_account_id OR (s.cash_account_id IS NULL AND a.code = '1110'))`;

  const excludedGlOnlySources = sql`(
    'manual',
    'opening_balance',
    'cashier_shift_variance',
    'cashier_shift_variance_adj',
    'cashier_shift_safe_sweep',
    'treasury_transfer',
    'bank_fee_adjustment',
    'forex_revaluation',
    'marketplace_settlement',
    'withholding_tax_remittance',
    'depreciation',
    'fiscal_close',
    'fiscal_year_close',
    'fiscal_period_close',
    'supplier_advance_application'
  )`;
  // NOTE: cash_drawer_safe_drop/replenishment journals are excluded
  // from the DRAWER GL side only (their drawer leg is verified by
  // safe_transfer_gl_parity and the drawer subledger side excludes
  // the same rows); the SAFE GL side includes them, matching the
  // mirrored safe subledger side.

  const treasuryTransferParityBranch = caps.hasTreasuryTransfers
    ? sql`
      UNION ALL
      SELECT
        'treasury_transfer_gl_parity'::text AS scope,
        t.id AS reference_id,
        COALESCE(t.amount, 0)::numeric AS treasury_amount,
        LEAST(COALESCE(gl.to_net, 0), COALESCE(gl.from_net, 0))::numeric AS gl_amount,
        GREATEST(
          ABS(COALESCE(t.amount, 0) - COALESCE(gl.to_net, 0)),
          ABS(COALESCE(t.amount, 0) - COALESCE(gl.from_net, 0))
        )::numeric AS drift
      FROM treasury_transfers t
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(CASE WHEN l.account_id = t.to_account_id THEN l.debit - l.credit ELSE 0 END), 0) AS to_net,
          COALESCE(SUM(CASE WHEN l.account_id = t.from_account_id THEN l.credit - l.debit ELSE 0 END), 0) AS from_net
        FROM journal_entries je
        JOIN journal_entry_lines l
          ON l.journal_entry_id = je.id
         AND l.tenant_id = je.tenant_id
        WHERE je.tenant_id = t.tenant_id
          AND je.status = 'posted'
          AND je.reversed_by_entry_id IS NULL
          AND (
            (t.journal_entry_id IS NOT NULL AND je.id = t.journal_entry_id)
            OR (t.journal_entry_id IS NULL AND je.source_type = 'treasury_transfer' AND je.source_id = t.id)
          )
      ) gl ON TRUE
      WHERE t.tenant_id = ${tenantId}
        AND (
          ABS(COALESCE(t.amount, 0) - COALESCE(gl.to_net, 0)) > ${tolerance}
          OR ABS(COALESCE(t.amount, 0) - COALESCE(gl.from_net, 0)) > ${tolerance}
        )
    `
    : sql``;

  return sql`
    WITH resolved_accounts AS (
      SELECT a.id, a.code,
        CASE
          WHEN a.id = s.cash_account_id OR (s.cash_account_id IS NULL AND a.code = '1110') THEN 'drawer'
          WHEN a.code = '1111' THEN 'safe'
          WHEN a.code = '1125' THEN 'wallet'
          WHEN a.id = s.bank_account_id OR (s.bank_account_id IS NULL AND a.code = '1120') THEN 'bank'
        END AS role
      FROM accounting_accounts a
      LEFT JOIN accounting_settings s
        ON s.tenant_id = a.tenant_id
       AND s.id = 1
      WHERE a.tenant_id = ${tenantId}
        AND (
          a.id = s.cash_account_id
          OR (s.cash_account_id IS NULL AND a.code = '1110')
          OR a.code = '1111'
          OR a.code = '1125'
          OR a.id = s.bank_account_id
          OR (s.bank_account_id IS NULL AND a.code = '1120')
        )
    ),
    treasury_by_account AS (
      SELECT
        ra.id AS account_id,
        COALESCE(SUM(
          CASE
            WHEN ra.role = 'safe' AND tt.txn_type IN ('safe_drop', 'safe_replenishment') THEN -tt.amount
            ELSE tt.amount
          END
        ), 0)::numeric AS amount
      FROM resolved_accounts ra
      LEFT JOIN treasury_transactions tt
        ON tt.tenant_id = ${tenantId}
       AND COALESCE(tt.txn_type, '') NOT IN (
          'transfer_out',
          'transfer_in',
          'drawer_transfer_out',
          'drawer_transfer_in'
        )
       AND (
          -- safe rows mirror into the safe account; their drawer leg
          -- is verified by safe_transfer_gl_parity, so they are not
          -- also counted on the drawer side here.
          (ra.role = 'safe' AND tt.txn_type IN ('safe_drop', 'safe_replenishment'))
          OR (
            COALESCE(tt.txn_type, '') NOT IN ('safe_drop', 'safe_replenishment')
            AND (
              ${chartExpr} = ra.id
              OR (
                ${chartExpr} IS NULL
                AND (
                  (ra.role = 'drawer' AND tt.payment_channel = 'cash')
                  OR (ra.role = 'bank' AND tt.payment_channel IS NOT NULL AND tt.payment_channel <> 'cash')
                )
              )
            )
          )
        )
       AND NOT (
          COALESCE(tt.txn_type, '') = 'movement_reversal'
          AND EXISTS (
            SELECT 1
            FROM treasury_transactions orig
            WHERE orig.tenant_id = tt.tenant_id
              AND orig.reference_type = 'cashier_shift'
              AND orig.reference_id = tt.reference_id
              AND orig.txn_type IN ('safe_drop', 'safe_replenishment')
              AND to_jsonb(tt)->>'request_key' = ('reverse-tt-' || orig.id::text)
          )
        )
      GROUP BY ra.id
    ),
    gl_by_account AS (
      SELECT
        ra.id AS account_id,
        COALESCE(SUM(
          CASE
            WHEN j.id IS NULL THEN 0
            WHEN orig_j.id IS NOT NULL
             AND (
                COALESCE(orig_j.source_type, '') IN ('cash_drawer_safe_drop', 'cash_drawer_safe_replenishment')
                OR COALESCE(orig_j.source_type, '') IN ${excludedGlOnlySources}
                OR COALESCE(orig_j.source_type, '') LIKE 'pdc_cheque_%'
                OR COALESCE(orig_j.source_type, '') LIKE 'fixed_asset_%'
             ) THEN 0
            ELSE l.debit - l.credit
          END
        ), 0)::numeric AS amount
      FROM resolved_accounts ra
      LEFT JOIN journal_entry_lines l
        ON l.account_id = ra.id
       AND l.tenant_id = ${tenantId}
      LEFT JOIN journal_entries j
        ON j.id = l.journal_entry_id
       AND j.tenant_id = l.tenant_id
       AND j.status = 'posted'
       AND COALESCE(j.source_type, '') NOT IN ${excludedGlOnlySources}
       AND COALESCE(j.source_type, '') NOT LIKE 'pdc_cheque_%'
       AND COALESCE(j.source_type, '') NOT LIKE 'fixed_asset_%'
       AND NOT (
          ra.role = 'bank'
          AND COALESCE(j.source_type, '') IN ('sale', 'sale_cancel', 'sale_edit', 'sale_edit_reversal', 'van_field_sale_reclassification')
       )
       AND NOT (
          ra.role = 'drawer'
          AND COALESCE(j.source_type, '') IN ('cash_drawer_safe_drop', 'cash_drawer_safe_replenishment')
       )
      LEFT JOIN journal_entries orig_j
        ON orig_j.id = j.reversal_of_entry_id
       AND orig_j.tenant_id = j.tenant_id
      GROUP BY ra.id
    )
    SELECT
      ('treasury_subledger_vs_gl:' || ra.code)::text AS scope,
      ra.id AS reference_id,
      t.amount AS treasury_amount,
      g.amount AS gl_amount,
      t.amount - g.amount AS drift
    FROM resolved_accounts ra
    JOIN treasury_by_account t ON t.account_id = ra.id
    JOIN gl_by_account g ON g.account_id = ra.id
    WHERE ABS(t.amount - g.amount) > ${tolerance}
    UNION ALL
    SELECT
      'safe_transfer_gl_parity'::text AS scope,
      tt.id AS reference_id,
      COALESCE(tt.amount, 0)::numeric AS treasury_amount,
      COALESCE(gl.drawer_net, 0)::numeric AS gl_amount,
      COALESCE(tt.amount, 0)::numeric - COALESCE(gl.drawer_net, 0)::numeric AS drift
    FROM treasury_transactions tt
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(l.debit - l.credit), 0) AS drawer_net
      FROM journal_entries je
      JOIN journal_entry_lines l
        ON l.journal_entry_id = je.id
       AND l.tenant_id = je.tenant_id
      JOIN accounting_accounts a
        ON a.id = l.account_id
       AND a.tenant_id = l.tenant_id
      LEFT JOIN accounting_settings s
        ON s.tenant_id = l.tenant_id
       AND s.id = 1
      WHERE je.tenant_id = tt.tenant_id
        AND je.status = 'posted'
        AND je.reversed_by_entry_id IS NULL
        AND je.source_type = ('cash_drawer_' || tt.txn_type)
        AND je.source_id = tt.id
        AND ${drawerCashAccountPredicate}
    ) gl ON TRUE
    WHERE tt.tenant_id = ${tenantId}
      AND tt.txn_type IN ('safe_drop', 'safe_replenishment')
      AND NOT EXISTS (
        SELECT 1
        FROM treasury_transactions rev
        WHERE rev.tenant_id = tt.tenant_id
          AND rev.reference_type = 'cashier_shift'
          AND rev.reference_id = tt.reference_id
          AND rev.txn_type = 'movement_reversal'
          AND to_jsonb(rev)->>'request_key' = ('reverse-tt-' || tt.id::text)
      )
      AND ABS(COALESCE(tt.amount, 0) - COALESCE(gl.drawer_net, 0)) > ${tolerance}
    ${treasuryTransferParityBranch}
  `;
}

/** INV-SHIFT-WINDOW-LATEST-OPENED for a row of `alias` inside shift `cs`. */
function ownShiftWindow(alias: string) {
  return notInLaterShiftWindow({
    tenantId: sql`cs.tenant_id`,
    openerId: sql`cs.opened_by`,
    shiftId: sql`cs.id`,
    rowAt: sql.ref(`${alias}.created_at`),
    rowBranchId: sql.ref(`${alias}.branch_id`),
    rowLocationId: sql.ref(`${alias}.location_id`),
  });
}

function buildShiftSaleAttributionPredicate(): RawBuilder<unknown> {
  // Mirrors CashDrawerComputeService.shiftSaleCashAttribution for closed shifts
  // (INV-SHIFT-SALE-CASH-ATTRIBUTION): opener match OR POS station terminal_code
  // match when the sale creator had no covering shift of their own, OR that
  // creator's sale when this was the only shift whose window covered it.
  return sql`(
    (
      (s.created_by = cs.opened_by AND COALESCE(s.collection_status, '') <> 'prepaid_by_rep')
      OR (
        NULLIF(TRIM(COALESCE(to_jsonb(cs)->>'terminal_code', '')), '') IS NOT NULL
        AND NULLIF(TRIM(COALESCE(to_jsonb(s)->>'pos_terminal_code', '')), '') = TRIM(COALESCE(to_jsonb(cs)->>'terminal_code', ''))
        AND COALESCE(s.collection_status, '') <> 'prepaid_by_rep'
        AND NOT EXISTS (
          SELECT 1
          FROM cashier_shifts cs2
          WHERE cs2.tenant_id = cs.tenant_id
            AND cs2.opened_by = s.created_by
            AND s.created_at >= cs2.created_at
            AND (cs2.closed_at IS NULL OR s.created_at <= cs2.closed_at)
            AND (cs2.branch_id IS NULL OR s.branch_id IS NULL OR cs2.branch_id = s.branch_id)
            AND (cs2.location_id IS NULL OR s.location_id IS NULL OR cs2.location_id = s.location_id)
        )
      )
      OR (
        COALESCE(s.collection_status, '') <> 'prepaid_by_rep'
        AND NOT EXISTS (
          SELECT 1
          FROM cashier_shifts own
          WHERE own.tenant_id = cs.tenant_id
            AND own.opened_by = s.created_by
            AND s.created_at >= own.created_at
            AND (own.closed_at IS NULL OR s.created_at <= own.closed_at)
            AND (own.branch_id IS NULL OR s.branch_id IS NULL OR own.branch_id = s.branch_id)
            AND (own.location_id IS NULL OR s.location_id IS NULL OR own.location_id = s.location_id)
        )
        AND (
          SELECT COUNT(*)
          FROM cashier_shifts cover
          WHERE cover.tenant_id = cs.tenant_id
            AND s.created_at >= cover.created_at
            AND (cover.closed_at IS NULL OR s.created_at <= cover.closed_at)
            AND (cover.branch_id IS NULL OR s.branch_id IS NULL OR cover.branch_id = s.branch_id)
            AND (cover.location_id IS NULL OR s.location_id IS NULL OR cover.location_id = s.location_id)
            AND ${notInLaterShiftWindow({
              tenantId: sql`cover.tenant_id`,
              openerId: sql`cover.opened_by`,
              shiftId: sql`cover.id`,
              rowAt: sql`s.created_at`,
              rowBranchId: sql`s.branch_id`,
              rowLocationId: sql`s.location_id`,
            })}
        ) = 1
      )
    )
    AND ${ownShiftWindow('s')}
    AND s.created_at >= cs.created_at
    AND (cs.closed_at IS NULL OR s.created_at <= cs.closed_at)
    AND (cs.branch_id IS NULL OR s.branch_id IS NULL OR s.branch_id = cs.branch_id)
    AND (cs.location_id IS NULL OR s.location_id IS NULL OR s.location_id = cs.location_id)
  )`;
}

function buildCashierShiftsReconciliationQuery(
  tenantId: string,
  tolerance: number,
  caps: ExtendedSchemaCapabilities,
): RawBuilder<unknown> {
  const shiftSalePredicate = buildShiftSaleAttributionPredicate();

  const netDrawerMovementsExpr = caps.hasTreasuryTransactions
    ? sql`COALESCE((
        SELECT SUM(tt.amount)
        FROM treasury_transactions tt
        WHERE tt.tenant_id = cs.tenant_id
          AND ${shiftDrawerTreasuryRows(sql`cs.id`)}
          AND COALESCE(tt.payment_channel, 'cash') = 'cash'
          AND (tt.return_document_id IS NULL OR tt.txn_type = 'purchase_return_refund')
          AND COALESCE(tt.txn_type, '') NOT IN ('supplier_payment_schedule', 'supplier_payment', 'movement_reversal')
          AND NOT EXISTS (
            SELECT 1
            FROM treasury_transactions rev
            WHERE rev.tenant_id = tt.tenant_id
              AND rev.reference_type = 'cashier_shift'
              AND rev.reference_id = tt.reference_id
              AND rev.txn_type = 'movement_reversal'
              AND to_jsonb(rev)->>'request_key' = ('reverse-tt-' || tt.id::text)
          )
      ), 0)`
    : sql`0::numeric`;

  const cashSalesExpr = caps.hasSalePayments
    ? sql`COALESCE((
        SELECT SUM(
          CASE
            WHEN sp.has_payments THEN sp.cash_paid
            WHEN COALESCE(to_jsonb(s)->>'payment_channel', s.payment_type, '') = 'cash'
              AND (COALESCE(s.collection_status, '') <> 'cod' OR (COALESCE(s.paid_amount, 0) > 0 AND COALESCE(to_jsonb(s)->>'delivery_rep_id', '') = ''))
              THEN COALESCE(s.paid_amount, 0)
            ELSE 0
          END
        )
        FROM sales s
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) > 0 AS has_payments,
            COALESCE(SUM(CASE WHEN p.payment_channel = 'cash' AND (COALESCE(s.collection_status, '') <> 'cod' OR COALESCE(p.amount, 0) > 0) THEN p.amount ELSE 0 END), 0) AS cash_paid
          FROM sale_payments p
          WHERE p.tenant_id = s.tenant_id
            AND p.sale_id = s.id
        ) sp ON TRUE
        WHERE s.tenant_id = cs.tenant_id
          AND s.status = 'posted'
          AND ${shiftSalePredicate}
      ), 0)`
    : sql`COALESCE((
        SELECT SUM(COALESCE(s.paid_amount, 0))
        FROM sales s
        WHERE s.tenant_id = cs.tenant_id
          AND s.status = 'posted'
          AND COALESCE(to_jsonb(s)->>'payment_channel', s.payment_type, '') = 'cash'
          AND (COALESCE(s.collection_status, '') <> 'cod' OR (COALESCE(s.paid_amount, 0) > 0 AND COALESCE(to_jsonb(s)->>'delivery_rep_id', '') = ''))
          AND ${shiftSalePredicate}
      ), 0)`;

  const cancelledSaleCashExpr = caps.hasSalePayments
    ? sql`COALESCE((
        SELECT SUM(
          CASE
            WHEN sp.has_payments THEN sp.cash_paid
            WHEN COALESCE(to_jsonb(s)->>'payment_channel', s.payment_type, '') = 'cash'
              AND (COALESCE(s.collection_status, '') <> 'cod' OR COALESCE(to_jsonb(s)->>'delivery_rep_id', '') = '')
              THEN COALESCE(s.paid_amount, 0)
            ELSE 0
          END
        )
        FROM sales s
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) > 0 AS has_payments,
            COALESCE(SUM(CASE WHEN p.payment_channel = 'cash' THEN p.amount ELSE 0 END), 0) AS cash_paid
          FROM sale_payments p
          WHERE p.tenant_id = s.tenant_id
            AND p.sale_id = s.id
        ) sp ON TRUE
        WHERE s.tenant_id = cs.tenant_id
          AND s.status = 'cancelled'
          AND ${shiftSalePredicate}
      ), 0)`
    : sql`COALESCE((
        SELECT SUM(COALESCE(s.paid_amount, 0))
        FROM sales s
        WHERE s.tenant_id = cs.tenant_id
          AND s.status = 'cancelled'
          AND COALESCE(to_jsonb(s)->>'payment_channel', s.payment_type, '') = 'cash'
          AND (COALESCE(s.collection_status, '') <> 'cod' OR COALESCE(to_jsonb(s)->>'delivery_rep_id', '') = '')
          AND ${shiftSalePredicate}
      ), 0)`;

  const serviceCashExpr = caps.hasServices
    ? sql`COALESCE((
        SELECT SUM(sv.amount)
        FROM services sv
        WHERE sv.tenant_id = cs.tenant_id
          AND sv.created_by = cs.opened_by
          AND COALESCE(sv.payment_channel, 'cash') = 'cash'
          AND sv.created_at >= cs.created_at
          AND (cs.closed_at IS NULL OR sv.created_at <= cs.closed_at)
          AND (cs.branch_id IS NULL OR sv.branch_id IS NULL OR sv.branch_id = cs.branch_id)
          AND (cs.location_id IS NULL OR sv.location_id IS NULL OR sv.location_id = cs.location_id)
          AND ${ownShiftWindow('sv')}
      ), 0)`
    : sql`0::numeric`;

  const customerCollectionsExpr = caps.hasCustomerPayments
    ? sql`COALESCE((
        SELECT SUM(cp.amount)
        FROM customer_payments cp
        WHERE cp.tenant_id = cs.tenant_id
          AND cp.created_by = cs.opened_by
          AND COALESCE(cp.payment_channel, 'cash') = 'cash'
          AND NULLIF(to_jsonb(cp)->>'van_trip_id', '') IS NULL
          AND cp.created_at >= cs.created_at
          AND (cs.closed_at IS NULL OR cp.created_at <= cs.closed_at)
          AND (cs.branch_id IS NULL OR cp.branch_id IS NULL OR cp.branch_id = cs.branch_id)
          AND (cs.location_id IS NULL OR cp.location_id IS NULL OR cp.location_id = cs.location_id)
          AND ${ownShiftWindow('cp')}
      ), 0)`
    : sql`0::numeric`;

  const saleReturnCashRefundsExpr =
    caps.hasTreasuryTransactions && caps.hasReturnDocuments
      ? sql`COALESCE((
          SELECT SUM(ABS(tt.amount))
          FROM treasury_transactions tt
          JOIN return_documents rd
            ON rd.id = tt.return_document_id
           AND rd.tenant_id = tt.tenant_id
          WHERE tt.tenant_id = cs.tenant_id
            AND tt.reference_type = 'cashier_shift'
            AND tt.reference_id = cs.id
            AND tt.amount < 0
            AND rd.return_type = 'sale'
            AND COALESCE(tt.payment_channel, 'cash') = 'cash'
            AND rd.settlement_mode = 'refund'
        ), 0)`
      : sql`0::numeric`;

  const supplierPaymentsDirectExpr = caps.hasSupplierPayments
    ? sql`COALESCE((
        SELECT SUM(sp.amount)
        FROM supplier_payments sp
        WHERE sp.tenant_id = cs.tenant_id
          AND COALESCE(sp.payment_channel, 'cash') = 'cash'
          AND COALESCE(to_jsonb(sp)->>'cash_source', 'cash_drawer') <> 'main_treasury'
          AND sp.created_by = cs.opened_by
          AND sp.created_at >= cs.created_at
          AND (cs.closed_at IS NULL OR sp.created_at <= cs.closed_at)
          AND (cs.branch_id IS NULL OR sp.branch_id IS NULL OR sp.branch_id = cs.branch_id)
          AND (cs.location_id IS NULL OR sp.location_id IS NULL OR sp.location_id = cs.location_id)
          AND ${ownShiftWindow('sp')}
      ), 0)`
    : sql`0::numeric`;

  const supplierPaymentsShiftTreasuryExpr = caps.hasTreasuryTransactions
    ? sql`COALESCE((
        SELECT SUM(ABS(tt.amount))
        FROM treasury_transactions tt
        WHERE tt.tenant_id = cs.tenant_id
          AND tt.txn_type IN ('supplier_payment_schedule', 'supplier_payment')
          AND COALESCE(tt.payment_channel, 'cash') = 'cash'
          AND tt.reference_type = 'cashier_shift'
          AND tt.reference_id = cs.id
      ), 0)`
    : sql`0::numeric`;

  const expensesExpr = caps.hasExpenses
    ? sql`COALESCE((
        SELECT SUM(e.amount)
        FROM expenses e
        WHERE e.tenant_id = cs.tenant_id
          AND e.created_by = cs.opened_by
          AND NULLIF(to_jsonb(e)->>'cancelled_at', '') IS NULL
          AND COALESCE(to_jsonb(e)->>'cash_source', 'cash_drawer') = 'cash_drawer'
          AND e.created_at >= cs.created_at
          AND (cs.closed_at IS NULL OR e.created_at <= cs.closed_at)
          AND (cs.branch_id IS NULL OR e.branch_id IS NULL OR e.branch_id = cs.branch_id)
          AND (cs.location_id IS NULL OR e.location_id IS NULL OR e.location_id = cs.location_id)
          AND ${ownShiftWindow('e')}
      ), 0)`
    : sql`0::numeric`;

  return sql`
    WITH closed_shifts AS (
      SELECT
        cs.id AS shift_id,
        cs.doc_no,
        cs.closed_at,
        cs.expected_cash AS stored_expected_cash,
        cs.counted_cash,
        cs.variance AS stored_variance,
        (
          COALESCE(cs.opening_cash, 0)
          + ${netDrawerMovementsExpr}
          + CASE
              WHEN COALESCE(cs.opened_by, 0) > 0 AND cs.created_at IS NOT NULL THEN (
                ${cashSalesExpr}
                + ${cancelledSaleCashExpr}
                + ${serviceCashExpr}
                + ${customerCollectionsExpr}
                - ${saleReturnCashRefundsExpr}
                - (${supplierPaymentsDirectExpr} + ${supplierPaymentsShiftTreasuryExpr})
                - ${expensesExpr}
              )
              ELSE 0::numeric
            END
        )::numeric AS computed_expected_cash
      FROM cashier_shifts cs
      WHERE cs.tenant_id = ${tenantId}
        AND cs.status = 'closed'
    )
    SELECT
      shift_id,
      doc_no,
      stored_expected_cash,
      computed_expected_cash,
      counted_cash,
      stored_variance,
      COALESCE(stored_expected_cash, 0) - computed_expected_cash AS expected_drift,
      COALESCE(stored_variance, 0) - (COALESCE(counted_cash, 0) - COALESCE(stored_expected_cash, 0)) AS variance_drift
    FROM closed_shifts
    WHERE closed_at IS NULL
       OR stored_expected_cash IS NULL
       OR counted_cash IS NULL
       OR ABS(COALESCE(stored_expected_cash, 0) - computed_expected_cash) > ${tolerance}
       OR ABS(COALESCE(stored_variance, 0) - (COALESCE(counted_cash, 0) - COALESCE(stored_expected_cash, 0))) > ${tolerance}
  `;
}

function buildDocumentLinesTotalQuery(tenantId: string): RawBuilder<unknown> {
  // Mirrors computeInvoiceTotals (backend/src/common/utils/invoice-totals.ts):
  //   netGoods = GREATEST(0, subtotal - discount)
  //   total = netGoods + service_charge + (prices_include_tax ? 0 : tax_amount)
  //         + delivery_fee + tip_amount
  // For standard POS/restaurant/delivery/storefront sales, sales.subtotal equals
  // SUM(sale_items.line_total) (each line_total already reflects unit_price * qty
  // + modifiers - line_discount). For van_sale invoices, sales.subtotal stores the
  // gross authorized baseline while sales.discount includes both line-level price
  // cuts and invoice/cash discounts, so header math + line-bound invariants apply
  // without double-subtracting line discounts.
  const tol = DOCUMENT_LINES_TOTAL_TOLERANCE;
  return sql`
    WITH line_sums AS (
      SELECT
        si.sale_id,
        COUNT(*) AS line_count,
        COALESCE(SUM(COALESCE(si.line_total, 0)), 0)::numeric AS lines_subtotal
      FROM sale_items si
      WHERE si.tenant_id = ${tenantId}
      GROUP BY si.sale_id
    ),
    evaluated AS (
      SELECT
        s.id AS sale_id,
        s.doc_no,
        COALESCE(s.sale_origin, '') AS sale_origin,
        COALESCE(s.subtotal, 0)::numeric AS header_subtotal,
        COALESCE(li.lines_subtotal, 0)::numeric AS lines_subtotal,
        COALESCE(s.discount, 0)::numeric AS discount,
        COALESCE(s.tax_amount, 0)::numeric AS tax_amount,
        COALESCE(s.service_charge, 0)::numeric AS service_charge,
        COALESCE(s.delivery_fee, 0)::numeric AS delivery_fee,
        COALESCE(s.tip_amount, 0)::numeric AS tip_amount,
        COALESCE(s.prices_include_tax, FALSE) AS prices_include_tax,
        COALESCE(s.total, 0)::numeric AS stored_total,
        (
          GREATEST(0::numeric, COALESCE(s.subtotal, 0) - COALESCE(s.discount, 0))
          + COALESCE(s.service_charge, 0)
          + CASE WHEN COALESCE(s.prices_include_tax, FALSE) THEN 0::numeric ELSE COALESCE(s.tax_amount, 0) END
          + COALESCE(s.delivery_fee, 0)
          + COALESCE(s.tip_amount, 0)
        )::numeric AS header_expected_total,
        (
          GREATEST(0::numeric, COALESCE(li.lines_subtotal, 0) - COALESCE(s.discount, 0))
          + COALESCE(s.service_charge, 0)
          + CASE WHEN COALESCE(s.prices_include_tax, FALSE) THEN 0::numeric ELSE COALESCE(s.tax_amount, 0) END
          + COALESCE(s.delivery_fee, 0)
          + COALESCE(s.tip_amount, 0)
        )::numeric AS lines_expected_total
      FROM sales s
      LEFT JOIN line_sums li ON li.sale_id = s.id
      WHERE s.tenant_id = ${tenantId}
        AND s.status = 'posted'
    )
    SELECT
      sale_id,
      doc_no,
      sale_origin,
      stored_total,
      header_expected_total,
      lines_expected_total,
      header_subtotal,
      lines_subtotal,
      stored_total - CASE WHEN sale_origin = 'van_sale' THEN header_expected_total ELSE lines_expected_total END AS drift
    FROM evaluated
    WHERE ABS(stored_total - header_expected_total) > ${tol}
       OR (
         sale_origin <> 'van_sale'
         AND ABS(stored_total - lines_expected_total) > ${tol}
       )
       OR (
         sale_origin = 'van_sale'
         AND (
           lines_subtotal > header_subtotal + ${tol}
           OR GREATEST(0::numeric, header_subtotal - discount) > lines_subtotal + ${tol}
           OR (discount = 0 AND ABS(lines_subtotal - header_subtotal) > ${tol})
         )
       )
  `;
}

function buildStockLocationMovementsLedgerQuery(tenantId: string): RawBuilder<unknown> {
  // Per-warehouse stock reconciliation catches opposing drift (+10 / -10 across
  // two locations) that cancels out in global STOCK_MOVEMENTS_LEDGER and
  // STOCK_LOCATION_QUANTITIES.
  // Products with pre-multi-location history (movements with location_id IS NULL,
  // floating 'stock_assign' links, or non-zero unassigned location rows) are
  // excluded here because auto-drain moves legacy floating stock without
  // writing a matching location_id=NULL negative movement; their total remains
  // reconciled by STOCK_MOVEMENTS_LEDGER + STOCK_LOCATION_QUANTITIES.
  return sql`
    WITH legacy_unlocated_products AS (
      SELECT DISTINCT m.product_id
      FROM stock_movements m
      WHERE m.tenant_id = ${tenantId}
        AND m.product_id IS NOT NULL
        AND (m.location_id IS NULL OR COALESCE(m.movement_type, '') = 'stock_assign')
      UNION
      SELECT DISTINCT pls.product_id
      FROM product_location_stock pls
      WHERE pls.tenant_id = ${tenantId}
        AND pls.product_id IS NOT NULL
        AND pls.location_id IS NULL
        AND ABS(COALESCE(pls.qty, 0)) > 0.0005
    ),
    loc_stock AS (
      SELECT
        pls.product_id,
        pls.location_id,
        COALESCE(SUM(pls.qty), 0)::numeric AS location_qty
      FROM product_location_stock pls
      WHERE pls.tenant_id = ${tenantId}
        AND pls.product_id IS NOT NULL
        AND pls.location_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM legacy_unlocated_products lup WHERE lup.product_id = pls.product_id
        )
      GROUP BY pls.product_id, pls.location_id
    ),
    loc_ledger AS (
      SELECT
        m.product_id,
        m.location_id,
        COALESCE(SUM(m.qty), 0)::numeric AS ledger_qty
      FROM stock_movements m
      WHERE m.tenant_id = ${tenantId}
        AND m.product_id IS NOT NULL
        AND m.location_id IS NOT NULL
        AND COALESCE(m.movement_type, '') <> 'stock_assign'
        AND NOT EXISTS (
          SELECT 1 FROM legacy_unlocated_products lup WHERE lup.product_id = m.product_id
        )
      GROUP BY m.product_id, m.location_id
    )
    SELECT
      COALESCE(s.product_id, l.product_id) AS product_id,
      COALESCE(s.location_id, l.location_id) AS location_id,
      COALESCE(s.location_qty, 0)::numeric AS location_qty,
      COALESCE(l.ledger_qty, 0)::numeric AS ledger_qty,
      (COALESCE(s.location_qty, 0) - COALESCE(l.ledger_qty, 0))::numeric AS drift
    FROM loc_stock s
    FULL OUTER JOIN loc_ledger l
      ON l.product_id = s.product_id
     AND l.location_id = s.location_id
    WHERE ABS(COALESCE(s.location_qty, 0) - COALESCE(l.ledger_qty, 0)) > 0.0005
  `;
}

function buildStockReservedQtyIntegrityQuery(tenantId: string, caps: ExtendedSchemaCapabilities): RawBuilder<unknown> {
  // Active stock reservations are held across three independent source tables
  // (sales_order_items, online_orders, and warehouse_packages) rather than a
  // single table. All writers funnel through reserveLocationStock/releaseLocationStock,
  // which guarantees: (1) products.reserved_qty >= 0, (2) product_location_stock.reserved_qty >= 0,
  // and (3) products.reserved_qty = SUM(product_location_stock.reserved_qty) per product.
  const branches: RawBuilder<unknown>[] = [];

  if (caps.hasProductReservedQty) {
    branches.push(sql`
      SELECT
        'negative_product_reserved'::text AS issue_type,
        p.id AS product_id,
        NULL::bigint AS location_id,
        COALESCE(p.reserved_qty, 0)::numeric AS product_reserved_qty,
        0::numeric AS location_reserved_qty,
        COALESCE(p.reserved_qty, 0)::numeric AS drift
      FROM products p
      WHERE p.tenant_id = ${tenantId}
        AND COALESCE(p.reserved_qty, 0) < -0.0005
    `);
  }

  if (caps.hasLocationReservedQty) {
    branches.push(sql`
      SELECT
        'negative_location_reserved'::text AS issue_type,
        pls.product_id AS product_id,
        pls.location_id AS location_id,
        0::numeric AS product_reserved_qty,
        COALESCE(pls.reserved_qty, 0)::numeric AS location_reserved_qty,
        COALESCE(pls.reserved_qty, 0)::numeric AS drift
      FROM product_location_stock pls
      WHERE pls.tenant_id = ${tenantId}
        AND COALESCE(pls.reserved_qty, 0) < -0.0005
    `);
  }

  if (caps.hasProductReservedQty && caps.hasLocationReservedQty) {
    branches.push(sql`
      SELECT
        'reserved_global_vs_location_drift'::text AS issue_type,
        p.id AS product_id,
        NULL::bigint AS location_id,
        COALESCE(p.reserved_qty, 0)::numeric AS product_reserved_qty,
        COALESCE(loc_res.location_reserved_qty, 0)::numeric AS location_reserved_qty,
        (COALESCE(p.reserved_qty, 0) - COALESCE(loc_res.location_reserved_qty, 0))::numeric AS drift
      FROM products p
      LEFT JOIN (
        SELECT
          pls.product_id,
          COALESCE(SUM(pls.reserved_qty), 0)::numeric AS location_reserved_qty
        FROM product_location_stock pls
        WHERE pls.tenant_id = ${tenantId}
        GROUP BY pls.product_id
      ) loc_res ON loc_res.product_id = p.id
      WHERE p.tenant_id = ${tenantId}
        AND ABS(COALESCE(p.reserved_qty, 0) - COALESCE(loc_res.location_reserved_qty, 0)) > 0.0005
    `);
  }

  if (branches.length === 0) {
    return EMPTY_CHECK_QUERY;
  }

  return sql.join(branches, sql` UNION ALL `);
}

/**
 * Priority 4B-1 — Extended self-reconciliation integrity checks.
 * Runs inside the same REPEATABLE READ / READ ONLY snapshot as inspectAccountingIntegrity.
 */
export async function runExtendedAccountingIntegrityChecks(
  db: Kysely<Database>,
  tenantId: string,
  tolerance: number,
  check: IntegrityCheckRunner,
): Promise<void> {
  const caps = await probeExtendedSchema(db);

  await check(
    'STOCK_MOVEMENTS_LEDGER',
    caps.hasStockMovements ? buildStockMovementsLedgerQuery(tenantId) : EMPTY_CHECK_QUERY,
  );

  await check(
    'STOCK_LOCATION_MOVEMENTS_LEDGER',
    caps.hasStockMovements && caps.hasProductLocationStock
      ? buildStockLocationMovementsLedgerQuery(tenantId)
      : EMPTY_CHECK_QUERY,
  );

  await check(
    'STOCK_RESERVED_QTY_INTEGRITY',
    caps.hasProductReservedQty || caps.hasLocationReservedQty
      ? buildStockReservedQtyIntegrityQuery(tenantId, caps)
      : EMPTY_CHECK_QUERY,
  );

  await check(
    'TREASURY_GL_RECONCILIATION',
    caps.hasTreasuryTransactions ? buildTreasuryGlReconciliationQuery(tenantId, tolerance, caps) : EMPTY_CHECK_QUERY,
  );

  await check(
    'CASHIER_SHIFTS_RECONCILIATION',
    caps.hasCashierShifts ? buildCashierShiftsReconciliationQuery(tenantId, tolerance, caps) : EMPTY_CHECK_QUERY,
  );

  await check(
    'DOCUMENT_LINES_TOTAL',
    caps.hasSaleItemLineTotal ? buildDocumentLinesTotalQuery(tenantId) : EMPTY_CHECK_QUERY,
  );
}
