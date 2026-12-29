import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import {
  filterPurchases,
  mapPurchaseRows,
  paginatePurchases,
  summarizePurchases,
} from '../helpers/purchases-query.helper';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';
import {
  detectDuplicateBills,
  type DuplicateBillCheckResult,
  type HistoricalPurchaseRecord,
} from '../engines/duplicate-bill-detector.engine';

@Injectable()
export class PurchasesQueryService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private tenantPredicate(auth?: AuthContext, alias?: string) {
    if (!auth) return sql<boolean>`true`;
    const tenantId = requireTenantScope(auth).tenantId;
    return alias ? sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${tenantId}` : sql<boolean>`tenant_id = ${tenantId}`;
  }

  async fetchMappedPurchases(auth?: AuthContext): Promise<Array<Record<string, unknown>>> {
    const purchases = await this.db
      .selectFrom('purchases as p')
      .leftJoin('suppliers as s', (j) => j.onRef('s.id', '=', 'p.supplier_id').onRef('s.tenant_id', '=', 'p.tenant_id'))
      .leftJoin('branches as b', (j) => j.onRef('b.id', '=', 'p.branch_id').onRef('b.tenant_id', '=', 'p.tenant_id'))
      .leftJoin('stock_locations as l', (j) =>
        j.onRef('l.id', '=', 'p.location_id').onRef('l.tenant_id', '=', 'p.tenant_id'),
      )
      .leftJoin('users as u', (j) => j.onRef('u.id', '=', 'p.created_by').onRef('u.tenant_id', '=', 'p.tenant_id'))
      .select([
        'p.id',
        'p.doc_no',
        'p.supplier_id',
        's.name as supplier_name',
        'p.payment_type',
        'p.subtotal',
        'p.discount',
        'p.tax_rate',
        'p.tax_amount',
        'p.prices_include_tax',
        'p.total',
        'p.note',
        'p.status',
        'p.lifecycle_status',
        'p.matched_status',
        'p.branch_id',
        'p.location_id',
        'p.created_at',
        'b.name as branch_name',
        'l.name as location_name',
        'u.username as created_by_name',
        'p.required_date',
        'p.currency',
        'p.company_name',
        'p.contact_id',
        'p.shipping_address_id',
        'p.cost_center_id',
        'p.project_id',
        'p.import_project_id',
        'p.terms_template',
        // INV-PURCHASE-CANCEL-AMEND: the amend dialog rebuilds the
        // replacement from the original, so the detail/list payload
        // carries the supplier invoice number, cash source and the
        // amended-from link. to_jsonb keeps pre-migration hand-DDL
        // schemas readable.
        sql<string | null>`to_jsonb(p)->>'supplier_invoice_no'`.as('supplier_invoice_no'),
        sql<string | null>`to_jsonb(p)->>'cash_source'`.as('cash_source'),
        sql<string | null>`to_jsonb(p)->>'amended_from_purchase_id'`.as('amended_from_purchase_id'),
      ])
      .where(this.tenantPredicate(auth, 'p'))
      .orderBy('p.id', 'desc')
      .limit(500)
      .execute();

    const purchaseIds = purchases.map((row) => Number(row.id || 0)).filter((id) => id > 0);
    const items = purchaseIds.length
      ? await this.db
          .selectFrom('purchase_items')
          .select([
            'id',
            'purchase_id',
            'product_id',
            'product_name',
            'qty',
            'received_qty',
            'unit_cost',
            'line_total',
            'unit_name',
            'unit_multiplier',
            sql<string | null>`to_jsonb(purchase_items)->>'bonus_qty'`.as('bonus_qty'),
            sql<string | null>`to_jsonb(purchase_items)->>'location_id'`.as('location_id'),
            sql<string | null>`to_jsonb(purchase_items)->>'category_id'`.as('category_id'),
            sql<string | null>`to_jsonb(purchase_items)->>'batch_number'`.as('batch_number'),
          ])
          .where('purchase_id', 'in', purchaseIds)
          .where(this.tenantPredicate(auth))
          .orderBy('purchase_id', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : [];

    const attachments = purchaseIds.length
      ? await this.db
          .selectFrom('purchase_attachments')
          .select(['id', 'purchase_id', 'file_name', 'file_url', 'file_type', 'file_size'])
          .where('purchase_id', 'in', purchaseIds)
          .where(this.tenantPredicate(auth))
          .orderBy('purchase_id', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : [];

    return mapPurchaseRows(
      purchases as unknown as Array<Record<string, unknown>>,
      items as unknown as Array<Record<string, unknown>>,
      attachments as unknown as Array<Record<string, unknown>>,
    );
  }

  async listPurchases(query: Record<string, unknown>, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const page = Math.max(1, Number(query.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize || query.limit || 25)));
    const offset = (page - 1) * pageSize;
    const search = String(query.search || query.q || '').trim();
    const filter = String(query.filter || query.view || 'all')
      .trim()
      .toLowerCase();

    let qb = this.db
      .selectFrom('purchases as p')
      .leftJoin('suppliers as s', (j) => j.onRef('s.id', '=', 'p.supplier_id').onRef('s.tenant_id', '=', 'p.tenant_id'))
      .leftJoin('branches as b', (j) => j.onRef('b.id', '=', 'p.branch_id').onRef('b.tenant_id', '=', 'p.tenant_id'))
      .leftJoin('stock_locations as l', (j) =>
        j.onRef('l.id', '=', 'p.location_id').onRef('l.tenant_id', '=', 'p.tenant_id'),
      )
      .leftJoin('users as u', (j) => j.onRef('u.id', '=', 'p.created_by').onRef('u.tenant_id', '=', 'p.tenant_id'))
      .select([
        'p.id',
        'p.doc_no',
        'p.supplier_id',
        's.name as supplier_name',
        'p.payment_type',
        'p.subtotal',
        'p.discount',
        'p.tax_rate',
        'p.tax_amount',
        'p.prices_include_tax',
        'p.total',
        'p.note',
        'p.status',
        'p.lifecycle_status',
        'p.matched_status',
        'p.branch_id',
        'p.location_id',
        'p.created_at',
        'b.name as branch_name',
        'l.name as location_name',
        'u.username as created_by_name',
        'p.required_date',
        'p.currency',
        'p.company_name',
        'p.contact_id',
        'p.shipping_address_id',
        'p.cost_center_id',
        'p.project_id',
        'p.import_project_id',
        'p.terms_template',
        // INV-PURCHASE-CANCEL-AMEND: the amend dialog rebuilds the
        // replacement from the original, so the detail/list payload
        // carries the supplier invoice number, cash source and the
        // amended-from link. to_jsonb keeps pre-migration hand-DDL
        // schemas readable.
        sql<string | null>`to_jsonb(p)->>'supplier_invoice_no'`.as('supplier_invoice_no'),
        sql<string | null>`to_jsonb(p)->>'cash_source'`.as('cash_source'),
        sql<string | null>`to_jsonb(p)->>'amended_from_purchase_id'`.as('amended_from_purchase_id'),
        sql<number>`COUNT(*) OVER()`.as('total_count'),
        sql<number>`COALESCE(SUM(p.total) OVER(), 0)`.as('agg_total_amount'),
        sql<number>`COALESCE(SUM(CASE WHEN p.payment_type = 'cash' THEN p.total ELSE 0 END) OVER(), 0)`.as(
          'agg_cash_total',
        ),
        sql<number>`COALESCE(SUM(CASE WHEN p.payment_type = 'credit' THEN p.total ELSE 0 END) OVER(), 0)`.as(
          'agg_credit_total',
        ),
        sql<number>`COALESCE(SUM(CASE WHEN p.status = 'cancelled' THEN 1 ELSE 0 END) OVER(), 0)`.as(
          'agg_cancelled_count',
        ),
      ])
      .where(this.tenantPredicate(auth, 'p'));

    if (search) {
      qb = qb.where((eb) =>
        eb.or([
          eb('p.doc_no', 'ilike', `%${search}%`),
          eb('s.name', 'ilike', `%${search}%`),
          eb('p.note', 'ilike', `%${search}%`),
          eb('b.name', 'ilike', `%${search}%`),
          eb('l.name', 'ilike', `%${search}%`),
        ]),
      );
    }

    if (filter === 'cash') {
      qb = qb.where('p.payment_type', '=', 'cash');
    } else if (filter === 'credit') {
      qb = qb.where('p.payment_type', '=', 'credit');
    } else if (filter === 'cancelled') {
      qb = qb.where('p.status', '=', 'cancelled');
    }

    const lastSeenId = Math.max(0, Number(query.lastSeenId || query.lastId || query.cursor || 0));
    if (lastSeenId > 0) {
      qb = qb.where('p.id', '<', lastSeenId);
    }

    const purchases = await qb
      .orderBy('p.id', 'desc')
      .limit(pageSize)
      .offset(lastSeenId > 0 ? 0 : offset)
      .execute();

    const firstRow = (purchases[0] || {}) as Record<string, unknown>;
    const totalItems = purchases.length > 0 ? Number(firstRow.total_count || 0) : 0;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const rangeStart = totalItems > 0 ? (page - 1) * pageSize + 1 : 0;
    const rangeEnd = totalItems > 0 ? Math.min(page * pageSize, totalItems) : 0;
    const nextCursor = purchases.length === pageSize ? String(purchases[purchases.length - 1].id) : null;

    const pagedIds = purchases.map((r) => Number(r.id || 0)).filter((id) => id > 0);

    const [items, attachments] = pagedIds.length
      ? await Promise.all([
          this.db
            .selectFrom('purchase_items')
            .select([
              'id',
              'purchase_id',
              'product_id',
              'product_name',
              'qty',
              'received_qty',
              'unit_cost',
              'line_total',
              'unit_name',
              'unit_multiplier',
              sql<string | null>`to_jsonb(purchase_items)->>'bonus_qty'`.as('bonus_qty'),
              sql<string | null>`to_jsonb(purchase_items)->>'location_id'`.as('location_id'),
              sql<string | null>`to_jsonb(purchase_items)->>'category_id'`.as('category_id'),
              sql<string | null>`to_jsonb(purchase_items)->>'batch_number'`.as('batch_number'),
            ])
            .where('purchase_id', 'in', pagedIds)
            .where(this.tenantPredicate(auth))
            .orderBy('purchase_id', 'asc')
            .orderBy('id', 'asc')
            .execute(),
          this.db
            .selectFrom('purchase_attachments')
            .select(['id', 'purchase_id', 'file_name', 'file_url', 'file_type', 'file_size'])
            .where('purchase_id', 'in', pagedIds)
            .where('tenant_id', '=', scope.tenantId)
            .orderBy('purchase_id', 'asc')
            .orderBy('id', 'asc')
            .execute(),
        ])
      : [[], []];

    const hydratedRows = mapPurchaseRows(
      purchases as unknown as Array<Record<string, unknown>>,
      items as unknown as Array<Record<string, unknown>>,
      attachments as unknown as Array<Record<string, unknown>>,
    );

    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
    const baseSummary = summarizePurchases(hydratedRows, digits);
    const summary = {
      ...baseSummary,
      totalItems,
      totalAmount: purchases.length > 0 ? roundMoney(Number(firstRow.agg_total_amount || 0), digits) : 0,
      cashTotal: purchases.length > 0 ? roundMoney(Number(firstRow.agg_cash_total || 0), digits) : 0,
      creditTotal: purchases.length > 0 ? roundMoney(Number(firstRow.agg_credit_total || 0), digits) : 0,
      cancelledCount: purchases.length > 0 ? Number(firstRow.agg_cancelled_count || 0) : 0,
    };

    return {
      purchases: hydratedRows,
      pagination: { page, pageSize, totalItems, totalPages, rangeStart, rangeEnd, nextCursor },
      summary,
      scope,
    };
  }

  async getPurchaseById(id: number, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const purchaseRow = await this.db
      .selectFrom('purchases as p')
      .leftJoin('suppliers as s', (j) => j.onRef('s.id', '=', 'p.supplier_id').onRef('s.tenant_id', '=', 'p.tenant_id'))
      .leftJoin('branches as b', (j) => j.onRef('b.id', '=', 'p.branch_id').onRef('b.tenant_id', '=', 'p.tenant_id'))
      .leftJoin('stock_locations as l', (j) =>
        j.onRef('l.id', '=', 'p.location_id').onRef('l.tenant_id', '=', 'p.tenant_id'),
      )
      .leftJoin('users as u', (j) => j.onRef('u.id', '=', 'p.created_by').onRef('u.tenant_id', '=', 'p.tenant_id'))
      .select([
        'p.id',
        'p.doc_no',
        'p.supplier_id',
        's.name as supplier_name',
        'p.payment_type',
        'p.subtotal',
        'p.discount',
        'p.tax_rate',
        'p.tax_amount',
        'p.prices_include_tax',
        'p.total',
        'p.note',
        'p.status',
        'p.lifecycle_status',
        'p.matched_status',
        'p.branch_id',
        'p.location_id',
        'p.created_at',
        'b.name as branch_name',
        'l.name as location_name',
        'u.username as created_by_name',
        'p.required_date',
        'p.currency',
        'p.company_name',
        'p.contact_id',
        'p.shipping_address_id',
        'p.cost_center_id',
        'p.project_id',
        'p.import_project_id',
        'p.terms_template',
        // INV-PURCHASE-CANCEL-AMEND: the amend dialog rebuilds the
        // replacement from the original, so the detail/list payload
        // carries the supplier invoice number, cash source and the
        // amended-from link. to_jsonb keeps pre-migration hand-DDL
        // schemas readable.
        sql<string | null>`to_jsonb(p)->>'supplier_invoice_no'`.as('supplier_invoice_no'),
        sql<string | null>`to_jsonb(p)->>'cash_source'`.as('cash_source'),
        sql<string | null>`to_jsonb(p)->>'amended_from_purchase_id'`.as('amended_from_purchase_id'),
      ])
      .where('p.id', '=', id)
      .where(this.tenantPredicate(auth, 'p'))
      .executeTakeFirst();

    if (!purchaseRow) throw new AppError('Purchase not found', 'PURCHASE_NOT_FOUND', 404);

    const [items, attachments] = await Promise.all([
      this.db
        .selectFrom('purchase_items')
        .select([
          'id',
          'purchase_id',
          'product_id',
          'product_name',
          'qty',
          'received_qty',
          'unit_cost',
          'line_total',
          'unit_name',
          'unit_multiplier',
          sql<string | null>`to_jsonb(purchase_items)->>'bonus_qty'`.as('bonus_qty'),
          sql<string | null>`to_jsonb(purchase_items)->>'location_id'`.as('location_id'),
          sql<string | null>`to_jsonb(purchase_items)->>'category_id'`.as('category_id'),
          sql<string | null>`to_jsonb(purchase_items)->>'batch_number'`.as('batch_number'),
        ])
        .where('purchase_id', '=', id)
        .where(this.tenantPredicate(auth))
        .orderBy('id', 'asc')
        .execute(),
      this.db
        .selectFrom('purchase_attachments')
        .select(['id', 'purchase_id', 'file_name', 'file_url', 'file_type', 'file_size'])
        .where('purchase_id', '=', id)
        .where('tenant_id', '=', scope.tenantId)
        .orderBy('id', 'asc')
        .execute(),
    ]);

    const mapped = mapPurchaseRows(
      [purchaseRow as unknown as Record<string, unknown>],
      items as unknown as Array<Record<string, unknown>>,
      attachments as unknown as Array<Record<string, unknown>>,
    );

    return { purchase: mapped[0], scope };
  }

  async getPurchaseAttachment(
    purchaseId: number,
    attachmentId: number,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const row = await this.db
      .selectFrom('purchase_attachments as pa')
      .innerJoin('purchases as p', (j) =>
        j.onRef('p.id', '=', 'pa.purchase_id').onRef('p.tenant_id', '=', 'pa.tenant_id'),
      )
      .select([
        'pa.id',
        'pa.purchase_id',
        'pa.file_name',
        'pa.file_url',
        'pa.file_type',
        'pa.file_size',
        'pa.created_at',
        'pa.updated_at',
      ])
      .where('pa.id', '=', attachmentId)
      .where('pa.purchase_id', '=', purchaseId)
      .where('pa.tenant_id', '=', scope.tenantId)
      .where(sql<boolean>`p.tenant_id = ${scope.tenantId}`)
      .executeTakeFirst();

    if (!row) throw new AppError('Attachment not found', 'ATTACHMENT_NOT_FOUND', 404);
    return { attachment: row };
  }

  async listSupplierPayments(auth: AuthContext, query?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const page = Math.max(1, Number(query?.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(query?.pageSize || query?.limit || 50)));
    const offset = (page - 1) * pageSize;
    /* INV-SUPPLIER-ADVANCE-UI-WIRING: the advances card lists one
     * supplier's open advances — filter server-side (the list is
     * paginated, so a client-side filter would miss later pages). */
    const supplierFilter = Number(query?.supplierId || 0);
    let listQuery = this.db
      .selectFrom('supplier_payments as sp')
      .leftJoin('branches as b', (join: any) =>
        join.onRef('b.id', '=', 'sp.branch_id').onRef('b.tenant_id', '=', 'sp.tenant_id'),
      )
      .leftJoin('stock_locations as l', (join: any) =>
        join.onRef('l.id', '=', 'sp.location_id').onRef('l.tenant_id', '=', 'sp.tenant_id'),
      )
      .leftJoin('users as u', (join: any) =>
        join.onRef('u.id', '=', 'sp.created_by').onRef('u.tenant_id', '=', 'sp.tenant_id'),
      )
      .select([
        'sp.id',
        'sp.doc_no',
        'sp.supplier_id',
        'sp.amount',
        'sp.is_advance',
        'sp.applied_amount',
        'sp.note',
        'sp.payment_date',
        'sp.payment_channel',
        'sp.instapay_address',
        'sp.branch_id',
        'sp.location_id',
        'b.name as branch_name',
        'l.name as location_name',
        'u.username as created_by_name',
        sql<number>`count(*) over()`.as('total_count'),
      ])
      .where(this.tenantPredicate(auth, 'sp'));
    if (supplierFilter > 0) {
      listQuery = listQuery.where('sp.supplier_id', '=', supplierFilter);
    }
    const rows = await listQuery.orderBy('sp.id', 'desc').limit(pageSize).offset(offset).execute();
    const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;
    return {
      supplierPayments: rows.map((row) => ({
        id: String(row.id),
        docNo: row.doc_no || `ZPV-${row.id}`,
        supplierId: String(row.supplier_id),
        amount: Number(row.amount || 0),
        /* INV-SUPPLIER-ADVANCE-ASSET-ACCOUNT: the list must show an
         * advance separately from a settlement — same row shape, so
         * the supplier statement can split them. */
        isAdvance: row.is_advance === true,
        appliedAmount: Number(row.applied_amount || 0),
        remainingAdvance: Number(Number(row.amount || 0) - Number(row.applied_amount || 0)),
        note: row.note || '',
        date: row.payment_date,
        paymentChannel: row.payment_channel || 'cash',
        instapayAddress: row.instapay_address || '',
        createdBy: row.created_by_name || '',
        branchId: row.branch_id ? String(row.branch_id) : '',
        locationId: row.location_id ? String(row.location_id) : '',
        branchName: row.branch_name || '',
        locationName: row.location_name || '',
      })),
      total,
      page,
      pageSize,
      scope,
    };
  }

  /* INV-STATEMENT-PAYMENT-DETAILS: single supplier-payment read for the
   * supplier statement details button. The ledger row carries only the
   * payment id (reference_type 'supplier_payment'); the ZPV number, the
   * payment channel / IPA address and the journal number live on the
   * payment row and its journal entry, never on the ledger row. The
   * journal number is read from journal_entries.entry_no -- never
   * fabricated from the journal id (gapless numbering, INV-JE-NUMBERING-GAP).
   * A missing payment throws PAYMENT_NOT_FOUND, never PURCHASE_NOT_FOUND:
   * the id is a payment id, and a purchase lookup on it would either fail
   * with the wrong error or -- worse -- return an unrelated invoice whose
   * id happened to collide. */
  async getSupplierPaymentById(id: number, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const row = await this.db
      .selectFrom('supplier_payments as sp')
      .leftJoin('suppliers as s', (j) =>
        j.onRef('s.id', '=', 'sp.supplier_id').onRef('s.tenant_id', '=', 'sp.tenant_id'),
      )
      .leftJoin('branches as b', (j) => j.onRef('b.id', '=', 'sp.branch_id').onRef('b.tenant_id', '=', 'sp.tenant_id'))
      .leftJoin('stock_locations as l', (j) =>
        j.onRef('l.id', '=', 'sp.location_id').onRef('l.tenant_id', '=', 'sp.tenant_id'),
      )
      .leftJoin('users as u', (j) => j.onRef('u.id', '=', 'sp.created_by').onRef('u.tenant_id', '=', 'sp.tenant_id'))
      .select([
        'sp.id',
        'sp.doc_no',
        'sp.supplier_id',
        's.name as supplier_name',
        'sp.amount',
        'sp.is_advance',
        'sp.applied_amount',
        'sp.note',
        'sp.payment_date',
        'sp.payment_channel',
        'sp.instapay_address',
        'sp.branch_id',
        'sp.location_id',
        'b.name as branch_name',
        'l.name as location_name',
        'u.username as created_by_name',
      ])
      .where('sp.id', '=', id)
      .where(this.tenantPredicate(auth, 'sp'))
      .executeTakeFirst();

    if (!row) throw new AppError('Supplier payment not found', 'PAYMENT_NOT_FOUND', 404);

    const journal = await this.db
      .selectFrom('journal_entries')
      .select(['id', 'entry_no'])
      .where('source_type', '=', 'supplier_payment')
      .where('source_id', '=', id)
      .where('tenant_id', '=', scope.tenantId)
      .where('status', 'in', ['draft', 'posted'])
      .orderBy('id', 'desc')
      .executeTakeFirst();

    return {
      supplierPayment: {
        id: String(row.id),
        docNo: row.doc_no || `ZPV-${row.id}`,
        supplierId: String(row.supplier_id),
        supplierName: row.supplier_name || '',
        amount: Number(row.amount || 0),
        /* INV-SUPPLIER-ADVANCE-ASSET-ACCOUNT: see listSupplierPayments
         * above — the detail read carries the same advance split. */
        isAdvance: row.is_advance === true,
        appliedAmount: Number(row.applied_amount || 0),
        remainingAdvance: Number(Number(row.amount || 0) - Number(row.applied_amount || 0)),
        note: row.note || '',
        date: row.payment_date,
        paymentChannel: row.payment_channel || 'cash',
        instapayAddress: row.instapay_address || '',
        branchId: row.branch_id ? String(row.branch_id) : '',
        locationId: row.location_id ? String(row.location_id) : '',
        branchName: row.branch_name || '',
        locationName: row.location_name || '',
        createdBy: row.created_by_name || '',
        journalEntryId: journal ? String(journal.id) : '',
        journalNo: journal ? journal.entry_no || '' : '',
      },
      scope,
    };
  }

  /* INV-STATEMENT-CUSTOMER-PAYMENT-DETAILS: single customer-payment
   * read for the customer statement details button, mirroring
   * getSupplierPaymentById. Accepts the payment id, or the COL/REC
   * document number legacy van-collection ledger rows carry in
   * their note (their reference_id is the trip id, never a payment
   * or sale id). A missing payment throws PAYMENT_NOT_FOUND, never
   * SALE_NOT_FOUND. */
  async getCustomerPaymentById(idOrDocNo: string, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const ref = String(idOrDocNo || '').trim();
    const numericId = /^\d+$/.test(ref) ? Number(ref) : null;
    let query = this.db
      .selectFrom('customer_payments as cp')
      .leftJoin('customers as c', (j) =>
        j.onRef('c.id', '=', 'cp.customer_id').onRef('c.tenant_id', '=', 'cp.tenant_id'),
      )
      .leftJoin('delivery_representatives as dr', (j) =>
        j.onRef('dr.id', '=', 'cp.rep_id').onRef('dr.tenant_id', '=', 'cp.tenant_id'),
      )
      .leftJoin('branches as b', (j) => j.onRef('b.id', '=', 'cp.branch_id').onRef('b.tenant_id', '=', 'cp.tenant_id'))
      .leftJoin('stock_locations as l', (j) =>
        j.onRef('l.id', '=', 'cp.location_id').onRef('l.tenant_id', '=', 'cp.tenant_id'),
      )
      .leftJoin('users as u', (j) => j.onRef('u.id', '=', 'cp.created_by').onRef('u.tenant_id', '=', 'cp.tenant_id'))
      .select([
        'cp.id',
        'cp.customer_id',
        'c.name as customer_name',
        'cp.amount',
        'cp.note',
        'cp.payment_channel',
        'cp.instapay_address',
        'cp.transfer_reference',
        'cp.branch_id',
        'cp.location_id',
        'cp.created_at',
        'dr.name as rep_name',
        'b.name as branch_name',
        'l.name as location_name',
        'u.username as created_by_name',
      ])
      .where(this.tenantPredicate(auth, 'cp'));
    query = numericId != null ? query.where('cp.id', '=', numericId) : query.where('cp.note', 'like', `%#${ref}%`);
    const row = await query.executeTakeFirst();

    if (!row) throw new AppError('Customer payment not found', 'PAYMENT_NOT_FOUND', 404);

    const journal = await this.db
      .selectFrom('journal_entries')
      .select(['id', 'entry_no'])
      .where('source_type', 'in', ['customer_payment', 'van_field_collection'])
      .where('source_id', '=', Number(row.id))
      .where('tenant_id', '=', scope.tenantId)
      .where('status', 'in', ['draft', 'posted'])
      .orderBy('id', 'desc')
      .executeTakeFirst();

    const docNo =
      String(row.note || '')
        .match(/#((?:COL|REC)-[A-Z0-9-]+)/i)?.[1]
        ?.toUpperCase() || (numericId == null ? ref.toUpperCase() : `REC-${row.id}`);
    return {
      customerPayment: {
        id: String(row.id),
        docNo,
        customerId: String(row.customer_id),
        customerName: row.customer_name || '',
        amount: Number(row.amount || 0),
        note: row.note || '',
        date: row.created_at,
        paymentChannel: row.payment_channel || 'cash',
        instapayAddress: row.instapay_address || '',
        transferReference: row.transfer_reference || '',
        repName: row.rep_name || '',
        branchId: row.branch_id ? String(row.branch_id) : '',
        locationId: row.location_id ? String(row.location_id) : '',
        branchName: row.branch_name || '',
        locationName: row.location_name || '',
        createdBy: row.created_by_name || '',
        journalEntryId: journal ? String(journal.id) : '',
        journalNo: journal ? journal.entry_no || '' : '',
      },
      scope,
    };
  }

  async checkDuplicateBill(
    candidate: {
      supplierId: number;
      supplierInvoiceNo?: string;
      total?: number;
      date?: string;
      excludePurchaseId?: number;
    },
    auth: AuthContext,
  ): Promise<DuplicateBillCheckResult> {
    const scope = requireTenantScope(auth);
    if (!candidate.supplierId) {
      return {
        hasDuplicates: false,
        hasBlockingDuplicates: false,
        hasSuspiciousDuplicates: false,
        matches: [],
      };
    }

    const candidateSupplierId = Number(candidate.supplierId);
    const candidateDate = candidate.date ? new Date(candidate.date) : new Date();
    const ninetyDaysAgo = new Date(candidateDate.getTime() - 90 * 24 * 60 * 60 * 1000);

    // Prompt 9: targeted + bounded — exact supplier invoice number at
    // any age, otherwise only the recent window; never the supplier's
    // whole history into memory.
    const invoiceNo = String(candidate.supplierInvoiceNo || '').trim();
    const rows = await this.db
      .selectFrom('purchases')
      .select(['id', 'doc_no', 'supplier_id', 'supplier_invoice_no', 'total', 'created_at', 'status'])
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .where('supplier_id', '=', candidateSupplierId)
      .where('status', '!=', 'cancelled')
      .where((eb) =>
        invoiceNo
          ? eb.or([eb('created_at', '>=', ninetyDaysAgo), eb('supplier_invoice_no', '=', invoiceNo)])
          : eb('created_at', '>=', ninetyDaysAgo),
      )
      .orderBy('created_at', 'desc')
      .limit(200)
      .execute();

    const historical: HistoricalPurchaseRecord[] = rows.map((r) => ({
      id: Number(r.id),
      docNo: r.doc_no || `PUR-${r.id}`,
      supplierId: Number(r.supplier_id),
      supplierInvoiceNo: r.supplier_invoice_no || null,
      total: Number(r.total || 0),
      createdAt: r.created_at,
      status: r.status,
    }));

    return detectDuplicateBills(
      {
        supplierId: candidateSupplierId,
        supplierInvoiceNo: candidate.supplierInvoiceNo || null,
        total: Number(candidate.total || 0),
        date: candidateDate,
        excludePurchaseId: candidate.excludePurchaseId ? Number(candidate.excludePurchaseId) : null,
      },
      historical,
    );
  }
}
