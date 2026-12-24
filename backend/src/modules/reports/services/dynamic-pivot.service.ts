import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Kysely, sql } from 'kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import { ExecuteDynamicPivotDto, SavePivotTemplateDto } from '../dto/dynamic-pivot.dto';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import { buildDynamicPivotMatrix, type PivotResult } from '../engines/pivot-aggregation.engine';
import { runReadOnlyReport } from '../../../common/utils/read-only-report-tx';
import { reportBranchPredicate, scopeReportQuery } from '../../../common/utils/report-branch-scope.util';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import { resolveTenantDayRange } from '../helpers/reports-range.helper';

@Injectable()
export class DynamicPivotService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  /**
   * Executes dynamic multidimensional pivot aggregation across datasets
   */
  async executePivot(auth: AuthContext, dto: ExecuteDynamicPivotDto): Promise<PivotResult> {
    const scope = requireTenantScope(auth);
    if (auth.role === 'cashier') {
      throw new AppError(
        'تحليلات التقارير الديناميكية متاحة للإدارة والمراجعة فقط حفاظاً على الإغلاق الأعمى',
        'BLIND_CLOSE_FORBIDDEN',
        403,
      );
    }
    const tenantId = scope.tenantId;

    // The endpoint also admits sales-only users: cost, profit and expense
    // figures need a reporting permission.
    const canSeeCost =
      ['owner', 'admin', 'super_admin'].includes(String(auth.role)) ||
      ['*', 'reports', 'accounting', 'dashboard'].some((p) => auth.permissions?.includes(p));
    if (
      !canSeeCost &&
      (dto.dataset === 'inventory' ||
        dto.dataset === 'expenses' ||
        [dto.metric, dto.rowDimension, dto.colDimension].some((v) => String(v || '').startsWith('net_profit')))
    ) {
      throw new AppError('لا تملك صلاحية عرض بيانات التكلفة أو الربح أو المصروفات', 'FORBIDDEN', 403);
    }

    return runReadOnlyReport(this.db, async (db) => {
      const scoped = await scopeReportQuery(db, auth, dto);
      const tz = await getTenantTimezone(db, tenantId);
      const range = resolveTenantDayRange(dto.dateFrom, dto.dateTo, tz, { allowFullHistoryRange: true });
      let records: Array<Record<string, any>> = [];

      if (dto.dataset === 'sales') {
        const schemaFlags = (
          await sql<{ has_vfr: boolean; has_sp: boolean }>`
            SELECT
              (to_regclass('public.van_field_returns') IS NOT NULL) AS has_vfr,
              (to_regclass('public.sale_payments') IS NOT NULL) AS has_sp
          `.execute(db)
        ).rows[0];
        const hasVanFieldReturns = Boolean(schemaFlags?.has_vfr);
        const hasSalePayments = Boolean(schemaFlags?.has_sp);

        const paymentTypeExpr = hasSalePayments
          ? sql<string>`coalesce((
              select case
                when count(distinct sp.payment_channel) > 1 then 'mixed'
                when count(distinct sp.payment_channel) = 1 and coalesce(sum(sp.amount), 0) < greatest(0, s.total - coalesce(s.store_credit_used, 0)) then 'mixed'
                when count(distinct sp.payment_channel) = 1 then max(sp.payment_channel)
                else null
              end
              from sale_payments sp
              where sp.tenant_id = s.tenant_id and sp.sale_id = s.id
            ), s.payment_type)`
          : sql<string>`s.payment_type`;

        const paidAmountExpr = hasSalePayments
          ? sql<number>`coalesce((
              select sum(sp.amount) from sale_payments sp
              where sp.tenant_id = s.tenant_id and sp.sale_id = s.id
            ), s.paid_amount, 0)`
          : sql<number>`COALESCE(s.paid_amount, 0)`;

        const needsItemLevel =
          dto.rowDimension === 'category' ||
          dto.colDimension === 'category' ||
          dto.rowDimension === 'product' ||
          dto.colDimension === 'product';

        if (needsItemLevel) {
          const vanItemReturnAmountExpr = hasVanFieldReturns
            ? sql<number>`coalesce((
                select sum(
                  coalesce(nullif(it->>'qty', '')::numeric, 0)
                  * coalesce(
                      nullif(it->>'unitPrice', '')::numeric,
                      case when si.qty > 0 then coalesce(si.net_line_total, si.line_total) / si.qty else 0 end
                    )
                  * case when coalesce(s.total, 0) > 0 then greatest(0, 1 - coalesce(s.tax_amount, 0) / s.total) else 1 end
                )
                from van_field_returns vfr
                cross join lateral jsonb_array_elements(
                  case when jsonb_typeof(vfr.items_json) = 'array' then vfr.items_json else '[]'::jsonb end
                ) as it
                where vfr.tenant_id = si.tenant_id
                  and vfr.status = 'approved'
                  and vfr.sale_id = s.id
                  and (
                    nullif(it->>'saleItemId', '')::bigint = si.id
                    or (nullif(it->>'saleItemId', '') is null and nullif(it->>'productId', '')::bigint = si.product_id
                      -- the product may sit on two lines of one sale: count the return once
                      and si.id = (select min(x.id) from sale_items x where x.tenant_id = si.tenant_id
                        and x.sale_id = si.sale_id and x.product_id = si.product_id))
                  )
              ), 0)`
            : sql<number>`0`;

          const vanItemReturnProfitExpr = hasVanFieldReturns
            ? sql<number>`coalesce((
                select sum(
                  coalesce(nullif(it->>'qty', '')::numeric, 0)
                  * (
                      coalesce(
                        nullif(it->>'unitPrice', '')::numeric,
                        case when si.qty > 0 then coalesce(si.net_line_total, si.line_total) / si.qty else 0 end
                      )
                      * case when coalesce(s.total, 0) > 0 then greatest(0, 1 - coalesce(s.tax_amount, 0) / s.total) else 1 end
                      - coalesce(
                        si.cost_price,
                        coalesce(nullif(greatest(nullif(it->>'unitMultiplier', '')::numeric, 0), 0), 1)
                          * coalesce(nullif(it->>'costPrice', '')::numeric, p.cost_price, 0)
                      )
                    )
                )
                from van_field_returns vfr
                cross join lateral jsonb_array_elements(
                  case when jsonb_typeof(vfr.items_json) = 'array' then vfr.items_json else '[]'::jsonb end
                ) as it
                where vfr.tenant_id = si.tenant_id
                  and vfr.status = 'approved'
                  and vfr.sale_id = s.id
                  and (
                    nullif(it->>'saleItemId', '')::bigint = si.id
                    or (nullif(it->>'saleItemId', '') is null and nullif(it->>'productId', '')::bigint = si.product_id
                      -- the product may sit on two lines of one sale: count the return once
                      and si.id = (select min(x.id) from sale_items x where x.tenant_id = si.tenant_id
                        and x.sale_id = si.sale_id and x.product_id = si.product_id))
                  )
              ), 0)`
            : sql<number>`0`;

          const vanItemReturnQtyExpr = hasVanFieldReturns
            ? sql<number>`coalesce((
                select sum(coalesce(nullif(it->>'qty', '')::numeric, 0))
                from van_field_returns vfr
                cross join lateral jsonb_array_elements(
                  case when jsonb_typeof(vfr.items_json) = 'array' then vfr.items_json else '[]'::jsonb end
                ) as it
                where vfr.tenant_id = si.tenant_id
                  and vfr.status = 'approved'
                  and vfr.sale_id = s.id
                  and (
                    nullif(it->>'saleItemId', '')::bigint = si.id
                    or (nullif(it->>'saleItemId', '') is null and nullif(it->>'productId', '')::bigint = si.product_id
                      -- the product may sit on two lines of one sale: count the return once
                      and si.id = (select min(x.id) from sale_items x where x.tenant_id = si.tenant_id
                        and x.sale_id = si.sale_id and x.product_id = si.product_id))
                  )
              ), 0)`
            : sql<number>`0`;

          // Query at sale item level
          let query = (db as any)
            .selectFrom('sale_items as si')
            .innerJoin('sales as s', (j: any) =>
              j.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'),
            )
            .leftJoin('products as p', (j: any) =>
              j.onRef('p.id', '=', 'si.product_id').onRef('p.tenant_id', '=', 'si.tenant_id'),
            )
            .leftJoin('product_categories as cat', (j: any) =>
              j.onRef('cat.id', '=', 'p.category_id').onRef('cat.tenant_id', '=', 'p.tenant_id'),
            )
            .leftJoin('branches as b', (j: any) =>
              j.onRef('b.id', '=', 's.branch_id').onRef('b.tenant_id', '=', 's.tenant_id'),
            )
            .leftJoin('customers as c', (j: any) =>
              j.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
            )
            .leftJoin('users as u', (j: any) =>
              j.onRef('u.id', '=', 's.created_by').onRef('u.tenant_id', '=', 's.tenant_id'),
            )
            // INV-VAN-PROFIT-REP-REPORTING: the rep dimension attributes
            // by delivery_rep_id (the rep who owns the sale), not by the
            // login user who created it — a supervisor-created van sale
            // belongs to its rep. ID + name pair, per the engine's
            // `${dimension}_name` convention (dimension 'delivery_rep').
            .leftJoin('delivery_representatives as dr', (j: any) =>
              j.onRef('dr.id', '=', 's.delivery_rep_id').onRef('dr.tenant_id', '=', 's.tenant_id'),
            )
            .select([
              sql`to_char(s.created_at AT TIME ZONE ${tz}, 'YYYY-MM')`.as('date_month'),
              sql`to_char(s.created_at AT TIME ZONE ${tz}, 'YYYY-MM-DD')`.as('date_day'),
              'b.name as branch',
              'c.name as customer',
              'u.display_name as rep',
              's.delivery_rep_id as delivery_rep',
              'dr.name as delivery_rep_name',
              paymentTypeExpr.as('payment_type'),
              'p.name as product',
              'cat.name as category',
              sql<number>`(coalesce(si.net_line_total, si.line_total) - coalesce((
                select sum(ri.line_total - coalesce(ri.allocated_tax, 0))
                from return_items ri join return_documents rd
                  on rd.id = ri.return_document_id and rd.tenant_id = ri.tenant_id
                where ri.tenant_id = si.tenant_id and ri.sale_item_id = si.id
                  and rd.return_type = 'sale' and rd.invoice_id = s.id), 0) - ${vanItemReturnAmountExpr})`.as(
                'total_amount',
              ),
              sql<number>`(coalesce(si.net_line_total, si.line_total) - coalesce(si.cost_price, 0) * si.qty
                - coalesce((select sum(ri.line_total - coalesce(ri.allocated_tax, 0) -
                  ri.qty * coalesce(ri.cost_price, si.cost_price, 0))
                  from return_items ri join return_documents rd
                    on rd.id = ri.return_document_id and rd.tenant_id = ri.tenant_id
                  where ri.tenant_id = si.tenant_id and ri.sale_item_id = si.id
                    and rd.return_type = 'sale' and rd.invoice_id = s.id), 0) - ${vanItemReturnProfitExpr})`.as(
                'net_profit',
              ),
              sql<number>`(si.qty - coalesce((select sum(ri.qty)
                from return_items ri join return_documents rd
                  on rd.id = ri.return_document_id and rd.tenant_id = ri.tenant_id
                where ri.tenant_id = si.tenant_id and ri.sale_item_id = si.id
                  and rd.return_type = 'sale' and rd.invoice_id = s.id), 0) - ${vanItemReturnQtyExpr})`.as('quantity'),
            ])
            .where('s.tenant_id', '=', tenantId)
            .where('si.tenant_id', '=', tenantId)
            .where('s.status', '=', 'posted');

          if (range.from) query = query.where('s.created_at', '>=', range.from);
          if (range.to) query = query.where('s.created_at', '<=', range.to);
          query = query.where(reportBranchPredicate(scoped, 's.branch_id'));

          records = await query.limit(10001).execute();
          if (records.length > 10000)
            throw new BadRequestException(
              'التقرير يحتوي على أكثر من 10,000 سجل؛ يرجى تضييق الفترة حتى لا تظهر نتائج جزئية.',
            );
        } else {
          const vanHeaderReturnTotalExpr = hasVanFieldReturns
            ? sql<number>`coalesce((select sum(vfr.total_amount) from van_field_returns vfr where vfr.tenant_id = s.tenant_id and vfr.status = 'approved' and vfr.sale_id = s.id), 0)`
            : sql<number>`0`;
          const vanHeaderReturnNetExpr = hasVanFieldReturns
            ? sql<number>`coalesce((
                select sum(
                  vfr.total_amount - case when coalesce(s.total, 0) > 0 then least(vfr.total_amount, vfr.total_amount * coalesce(s.tax_amount, 0) / s.total) else 0 end
                )
                from van_field_returns vfr
                where vfr.tenant_id = s.tenant_id and vfr.status = 'approved' and vfr.sale_id = s.id
              ), 0)`
            : sql<number>`0`;
          const vanHeaderReturnCogsExpr = hasVanFieldReturns
            ? sql<number>`coalesce((
                select sum(
                  coalesce(nullif(it->>'qty', '')::numeric, 0)
                  * coalesce(
                      si2.cost_price,
                      si3.cost_price,
                      coalesce(nullif(greatest(nullif(it->>'unitMultiplier', '')::numeric, 0), 0), 1)
                        * coalesce(nullif(it->>'costPrice', '')::numeric, p2.cost_price, 0)
                    )
                )
                from van_field_returns vfr
                cross join lateral jsonb_array_elements(
                  case when jsonb_typeof(vfr.items_json) = 'array' then vfr.items_json else '[]'::jsonb end
                ) as it
                left join sale_items si2 on si2.id = nullif(it->>'saleItemId', '')::bigint and si2.tenant_id = vfr.tenant_id
                  and si2.sale_id = vfr.sale_id and si2.product_id = nullif(it->>'productId', '')::bigint
                left join lateral (
                  select case when count(*) = 1 then max(x.cost_price) end as cost_price from sale_items x
                  where x.tenant_id = vfr.tenant_id and x.sale_id = vfr.sale_id
                    and x.product_id = nullif(it->>'productId', '')::bigint
                ) si3 on true
                left join products p2 on p2.id = nullif(it->>'productId', '')::bigint and p2.tenant_id = vfr.tenant_id
                where vfr.tenant_id = s.tenant_id and vfr.status = 'approved' and vfr.sale_id = s.id
              ), 0)`
            : sql<number>`0`;

          // Query at sale header level
          let query = db
            .selectFrom('sales as s')
            .leftJoin('branches as b', (j: any) =>
              j.onRef('b.id', '=', 's.branch_id').onRef('b.tenant_id', '=', 's.tenant_id'),
            )
            .leftJoin('customers as c', (j: any) =>
              j.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
            )
            .leftJoin('users as u', (j: any) =>
              j.onRef('u.id', '=', 's.created_by').onRef('u.tenant_id', '=', 's.tenant_id'),
            )
            // INV-VAN-PROFIT-REP-REPORTING: same rep dimension as the
            // item-level query (delivery_rep_id, not the login user).
            .leftJoin('delivery_representatives as dr', (j: any) =>
              j.onRef('dr.id', '=', 's.delivery_rep_id').onRef('dr.tenant_id', '=', 's.tenant_id'),
            )
            .select([
              sql`to_char(s.created_at AT TIME ZONE ${tz}, 'YYYY-MM')`.as('date_month'),
              sql`to_char(s.created_at AT TIME ZONE ${tz}, 'YYYY-MM-DD')`.as('date_day'),
              'b.name as branch',
              'c.name as customer',
              'u.display_name as rep',
              's.delivery_rep_id as delivery_rep',
              'dr.name as delivery_rep_name',
              paymentTypeExpr.as('payment_type'),
              's.order_type as order_type',
              's.status as status',
              sql<number>`(s.total - coalesce((select sum(rd.total) from return_documents rd where rd.tenant_id = s.tenant_id and rd.return_type = 'sale' and rd.invoice_id = s.id), 0) - ${vanHeaderReturnTotalExpr})`.as(
                'total_amount',
              ),
              paidAmountExpr.as('paid_amount'),
              sql<number>`(s.total - coalesce(s.tax_amount, 0) - case when s.delivery_fee_mode = 'store_fleet' then 0 else coalesce(s.delivery_fee, 0) end - coalesce(s.tip_amount, 0)
                - coalesce((select sum(si.qty * coalesce(si.cost_price, 0))
                   from sale_items si where si.tenant_id = s.tenant_id and si.sale_id = s.id), 0)
                - coalesce((select sum(ri.line_total - coalesce(ri.allocated_tax, 0) -
                  ri.qty * coalesce(ri.cost_price, 0))
                  from return_documents rd join return_items ri
                    on ri.return_document_id = rd.id and ri.tenant_id = rd.tenant_id
                  where rd.tenant_id = s.tenant_id and rd.return_type = 'sale' and rd.invoice_id = s.id), 0)
                - (${vanHeaderReturnNetExpr} - ${vanHeaderReturnCogsExpr}))`.as('net_profit'),
              sql<number>`1`.as('quantity'),
            ])
            .where('s.tenant_id', '=', tenantId)
            .where('s.status', '=', 'posted');

          if (range.from) query = query.where('s.created_at', '>=', range.from);
          if (range.to) query = query.where('s.created_at', '<=', range.to);
          query = query.where(reportBranchPredicate(scoped, 's.branch_id'));

          records = await query.limit(10001).execute();
          if (records.length > 10000)
            throw new BadRequestException(
              'التقرير يحتوي على أكثر من 10,000 سجل؛ يرجى تضييق الفترة حتى لا تظهر نتائج جزئية.',
            );
        }
      } else if (dto.dataset === 'purchases') {
        let query = db
          .selectFrom('purchases as p')
          .leftJoin('suppliers as sup', (j: any) =>
            j.onRef('sup.id', '=', 'p.supplier_id').onRef('sup.tenant_id', '=', 'p.tenant_id'),
          )
          .leftJoin('branches as b', (j: any) =>
            j.onRef('b.id', '=', 'p.branch_id').onRef('b.tenant_id', '=', 'p.tenant_id'),
          )
          .select([
            sql`to_char(p.created_at AT TIME ZONE ${tz}, 'YYYY-MM')`.as('date_month'),
            sql`to_char(p.created_at AT TIME ZONE ${tz}, 'YYYY-MM-DD')`.as('date_day'),
            'sup.name as supplier',
            'b.name as branch',
            'p.status as status',
            sql<number>`p.total`.as('total_amount'),
            sql<number>`0`.as('net_profit'),
            sql<number>`1`.as('quantity'),
          ])
          .where('p.tenant_id', '=', tenantId)
          .where('p.status', '=', 'posted');

        if (range.from) query = query.where('p.created_at', '>=', range.from);
        if (range.to) query = query.where('p.created_at', '<=', range.to);
        query = query.where(reportBranchPredicate(scoped, 'p.branch_id'));

        records = await query.limit(10001).execute();
        if (records.length > 10000)
          throw new BadRequestException(
            'التقرير يحتوي على أكثر من 10,000 سجل؛ يرجى تضييق الفترة حتى لا تظهر نتائج جزئية.',
          );
      } else if (dto.dataset === 'inventory') {
        const query = (db as any)
          .selectFrom('product_location_stock as pls')
          .innerJoin('products as p', (j: any) =>
            j.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
          )
          .leftJoin('product_categories as cat', (j: any) =>
            j.onRef('cat.id', '=', 'p.category_id').onRef('cat.tenant_id', '=', 'p.tenant_id'),
          )
          .leftJoin('stock_locations as loc', (j: any) =>
            j.onRef('loc.id', '=', 'pls.location_id').onRef('loc.tenant_id', '=', 'pls.tenant_id'),
          )
          .select([
            'loc.name as branch',
            'cat.name as category',
            'p.name as product',
            sql<number>`(pls.qty * COALESCE(p.cost_price, 0))`.as('total_amount'),
            sql<number>`pls.qty`.as('quantity'),
          ])
          .where('pls.tenant_id', '=', tenantId)
          .where(reportBranchPredicate(scoped, sql`coalesce(pls.branch_id, loc.branch_id)`));

        records = await query.limit(10001).execute();
        if (records.length > 10000)
          throw new BadRequestException(
            'التقرير يحتوي على أكثر من 10,000 سجل؛ يرجى تضييق الفترة حتى لا تظهر نتائج جزئية.',
          );
      } else if (dto.dataset === 'expenses') {
        let query = db
          .selectFrom('expenses as e')
          .leftJoin('branches as b', (j: any) =>
            j.onRef('b.id', '=', 'e.branch_id').onRef('b.tenant_id', '=', 'e.tenant_id'),
          )
          .select([
            sql`to_char(e.expense_date AT TIME ZONE ${tz}, 'YYYY-MM')`.as('date_month'),
            sql`to_char(e.expense_date AT TIME ZONE ${tz}, 'YYYY-MM-DD')`.as('date_day'),
            'b.name as branch',
            'e.title as category',
            'e.note as description',
            sql<number>`e.amount`.as('total_amount'),
            sql<number>`0`.as('net_profit'),
            sql<number>`1`.as('quantity'),
          ])
          .where('e.tenant_id', '=', tenantId)
          .where(sql<boolean>`NULLIF(to_jsonb(e)->>'cancelled_at', '') IS NULL`);

        if (range.from) query = query.where('e.expense_date', '>=', range.from);
        if (range.to) query = query.where('e.expense_date', '<=', range.to);
        query = query.where(reportBranchPredicate(scoped, 'e.branch_id'));

        records = await query.limit(10001).execute();
        if (records.length > 10000)
          throw new BadRequestException(
            'التقرير يحتوي على أكثر من 10,000 سجل؛ يرجى تضييق الفترة حتى لا تظهر نتائج جزئية.',
          );
      }

      return buildDynamicPivotMatrix({
        records,
        rowDimension: dto.rowDimension,
        colDimension: dto.colDimension,
        metric: dto.metric,
        digits: currencyMoneyDigits(await tenantBaseCurrency(db, tenantId)),
      });
    });
  }

  /**
   * Retrieves saved custom report templates
   */
  async getSavedTemplates(auth: AuthContext, dataset?: string): Promise<any[]> {
    const scope = requireTenantScope(auth);
    let query = this.db.selectFrom('custom_bi_pivot_reports').selectAll().where('tenant_id', '=', scope.tenantId);

    if (dataset) {
      query = query.where('dataset', '=', dataset);
    }

    return query.orderBy('is_favorite', 'desc').orderBy('name', 'asc').execute();
  }

  /**
   * Saves a pivot template for rapid reuse
   */
  async saveTemplate(auth: AuthContext, dto: SavePivotTemplateDto): Promise<{ success: boolean; id: string }> {
    const scope = requireTenantScope(auth);
    const id = `bi_${randomUUID()}`;

    await this.db
      .insertInto('custom_bi_pivot_reports')
      .values({
        id,
        tenant_id: scope.tenantId,
        name: dto.name,
        description: dto.description || null,
        dataset: dto.dataset,
        row_dimension: dto.rowDimension,
        col_dimension: dto.colDimension || null,
        metric: dto.metric,
        date_from: dto.dateFrom || null,
        date_to: dto.dateTo || null,
        filters: dto.filters ? JSON.stringify(dto.filters) : null,
        created_by: auth.userId || null,
        is_favorite: Boolean(dto.isFavorite),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();

    return { success: true, id };
  }

  /**
   * Deletes a saved pivot report template
   */
  async deleteTemplate(auth: AuthContext, templateId: string): Promise<{ success: boolean }> {
    const scope = requireTenantScope(auth);

    const existing = await this.db
      .selectFrom('custom_bi_pivot_reports')
      .select('id')
      .where('id', '=', templateId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();

    if (!existing) {
      throw new NotFoundException('Template not found');
    }

    await this.db
      .deleteFrom('custom_bi_pivot_reports')
      .where('id', '=', templateId)
      .where('tenant_id', '=', scope.tenantId)
      .execute();

    return { success: true };
  }
}
