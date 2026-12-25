import { Kysely, sql } from 'kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { ReportRangeQueryDto } from '../dto/report-query.dto';
import { parseRange } from './reports-range.helper';
import { documentReturnedQtyForSaleLineSql, vanReturnedQtyForSaleLineSql } from './reports-van-returns.helper';
import { reportBranchPredicate, scopeReportQuery } from '../../../common/utils/report-branch-scope.util';
import { tenantBaseCurrency } from '../../../common/utils/tenant-base-currency.util';
import { currencyMoneyDigits, roundMoney } from '../../../common/utils/money-minor-units.engine';

export interface MenuEngineeringItem {
  productId: number;
  productName: string;
  categoryName: string;
  qtySold: number;
  unitPrice: number;
  unitCost: number;
  unitMargin: number;
  totalRevenue: number;
  totalCost: number;
  totalMargin: number;
  foodCostPercentage: number;
  popularityShare: number;
  quadrant: 'star' | 'plowhorse' | 'puzzle' | 'dog';
  quadrantLabelAr: string;
  recommendation: string;
}

export interface MenuEngineeringSummary {
  totalItems: number;
  totalUnitsSold: number;
  totalRevenue: number;
  totalCost: number;
  totalMargin: number;
  overallFoodCostPercentage: number;
  averageUnitMargin: number;
  popularityHurdleRate: number;
  starCount: number;
  plowhorseCount: number;
  puzzleCount: number;
  dogCount: number;
  potentialProfitUplift: number;
}

export interface QuadrantClassification {
  quadrant: 'star' | 'plowhorse' | 'puzzle' | 'dog';
  quadrantLabelAr: string;
  recommendation: string;
}

export function classifyMenuEngineeringQuadrant(
  popularityShare: number,
  hurdlePopularity: number,
  unitMargin: number,
  avgMarginPerUnit: number,
): QuadrantClassification {
  const isHighPopularity = popularityShare >= hurdlePopularity;
  const isHighMargin = unitMargin >= avgMarginPerUnit;

  if (isHighMargin && isHighPopularity) {
    return {
      quadrant: 'star',
      quadrantLabelAr: 'نجم (Star)',
      recommendation: 'صنف بطل في المنيو: حافظ على ثبات جودته وموقعه المميز في القائمة.',
    };
  } else if (!isHighMargin && isHighPopularity) {
    return {
      quadrant: 'plowhorse',
      quadrantLabelAr: 'حصان جر (Plowhorse)',
      recommendation: 'صنف مرتفع المبيعات بربحية منخفضة: ارفع السعر بنسبة 5-8% أو قلل تكلفة مكوناته لتحسين الهامش.',
    };
  } else if (isHighMargin && !isHighPopularity) {
    return {
      quadrant: 'puzzle',
      quadrantLabelAr: 'لغز (Puzzle)',
      recommendation:
        'صنف عالي الربحية لكنه قليل الطلب: أعد إبرازه في المنيو ودرّب فريق الصالة على اقتراحه (Upselling).',
    };
  } else {
    return {
      quadrant: 'dog',
      quadrantLabelAr: 'صنف خاسر (Dog)',
      recommendation: 'صنف ضعيف المبيعات والربح: ادرسه بعناية وفكر في حذفه من القائمة لتوفير الهدر ومساحة التخزين.',
    };
  }
}

export async function buildMenuEngineeringReport(
  db: Kysely<Database>,
  query: ReportRangeQueryDto,
  auth: AuthContext,
  // Tenant business timezone for the default range. Callers with a
  // tenant pass the resolved zone; without it parseRange falls back
  // to the canonical env-or-Cairo default, never UTC.
  timezone?: string,
): Promise<{ summary: MenuEngineeringSummary; items: MenuEngineeringItem[] }> {
  const scope = requireTenantScope(auth);
  query = await scopeReportQuery(db, auth, query);
  const digits = currencyMoneyDigits(await tenantBaseCurrency(db, scope.tenantId));
  const money = (value: number) => roundMoney(value, digits);
  const range = parseRange(query, timezone);
  const fromDate = new Date(range.from);
  const toDate = new Date(range.to);

  // Minimal in-memory harnesses have no raw query support, hence no van returns.
  const vfr =
    typeof (db as unknown as { executeQuery?: unknown }).executeQuery === 'function'
      ? await sql<{ has_vfr: boolean }>`
          select (to_regclass('public.van_field_returns') is not null) as has_vfr
        `.execute(db)
      : null;
  // Per sale line, in sold units: what is left after both kinds of return.
  const netQty = sql<number>`greatest(si.qty - ${documentReturnedQtyForSaleLineSql()} - ${vanReturnedQtyForSaleLineSql(Boolean(vfr?.rows?.[0]?.has_vfr))}, 0)`;
  const netRevenue = sql<number>`coalesce(sum(si.line_total * ${netQty} / nullif(si.qty, 0)), 0)`;

  // 1. Fetch sales items during the range with product & category info
  const salesQuery = db
    .selectFrom('sale_items as si')
    .innerJoin('sales as s', (j) => j.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'))
    .innerJoin('products as p', (j) => j.onRef('p.id', '=', 'si.product_id').onRef('p.tenant_id', '=', 'si.tenant_id'))
    .leftJoin('product_categories as c', (join) =>
      join.onRef('c.id', '=', 'p.category_id').onRef('c.tenant_id', '=', 'p.tenant_id'),
    )
    // Prompt 9: aggregate in SQL per product — raw sale_items never
    // enter Node memory, however wide the (capped) range is.
    .select([
      'si.product_id',
      // Base pieces: products.cost_price is per piece, so qty and unit price are too.
      sql<number>`coalesce(sum(${netQty} * coalesce(si.unit_multiplier, 1)), 0)`.as('qty'),
      // Historical sale-line cost is per SOLD unit: no unit_multiplier on it. Lines that
      // predate it fall back to the current per-piece cost.
      sql<number>`coalesce(sum(${netQty} * coalesce(nullif(si.cost_price, 0),
        p.cost_price * coalesce(si.unit_multiplier, 1), 0)), 0)`.as('line_cost'),
      sql<number>`coalesce(max(si.unit_price / coalesce(nullif(si.unit_multiplier, 0), 1)), 0)`.as('unit_price'),
      netRevenue.as('line_total'),
      'p.name as product_name',
      'p.cost_price',
      'p.retail_price as catalog_price',
      'c.name as category_name',
    ] as const)
    .groupBy(['si.product_id', 'p.name', 'p.cost_price', 'p.retail_price', 'c.name'])
    .orderBy(netRevenue, 'desc')
    .limit(2000)
    .where('si.tenant_id', '=', scope.tenantId)
    .where('s.status', '=', 'posted')
    .where('s.created_at', '>=', fromDate)
    .where('s.created_at', '<=', toDate)
    .where(reportBranchPredicate(query, 's.branch_id'));

  const rawRows = await salesQuery.execute();

  // 2. Aggregate per product
  const productAggMap = new Map<
    number,
    {
      productId: number;
      productName: string;
      categoryName: string;
      qtySold: number;
      totalRevenue: number;
      totalCost: number;
      unitPrice: number;
    }
  >();

  for (const row of rawRows) {
    const pId = Number(row.product_id);
    const qty = Number(row.qty || 0);
    const total = Number(row.line_total || 0);
    const lineCost = Number(row.line_cost || 0);
    const unitPrice = Number(row.unit_price || row.catalog_price || 0);

    if (!productAggMap.has(pId)) {
      productAggMap.set(pId, {
        productId: pId,
        productName: row.product_name || `صنف #${pId}`,
        categoryName: row.category_name || 'أطباق رئيسية',
        qtySold: 0,
        totalRevenue: 0,
        totalCost: 0,
        unitPrice,
      });
    }

    const current = productAggMap.get(pId)!;
    current.qtySold += qty;
    current.totalRevenue += total;
    // Standard 35% food cost estimate when no cost is set anywhere.
    current.totalCost += lineCost > 0 ? lineCost : total * 0.35;
  }

  // Lines returned in full leave nothing sold.
  for (const [id, item] of productAggMap) {
    if (item.qtySold <= 0) productAggMap.delete(id);
  }

  const distinctCount = productAggMap.size;
  if (distinctCount === 0) {
    return {
      summary: {
        totalItems: 0,
        totalUnitsSold: 0,
        totalRevenue: 0,
        totalCost: 0,
        totalMargin: 0,
        overallFoodCostPercentage: 0,
        averageUnitMargin: 0,
        popularityHurdleRate: 0,
        starCount: 0,
        plowhorseCount: 0,
        puzzleCount: 0,
        dogCount: 0,
        potentialProfitUplift: 0,
      },
      items: [],
    };
  }

  // 3. Totals and benchmark hurdles
  let totalUnitsSold = 0;
  let totalRevenueAll = 0;
  let totalCostAll = 0;

  for (const item of productAggMap.values()) {
    totalUnitsSold += item.qtySold;
    totalRevenueAll += item.totalRevenue;
    totalCostAll += item.totalCost;
  }

  const totalMarginAll = totalRevenueAll - totalCostAll;
  const overallFoodCostPct = totalRevenueAll > 0 ? (totalCostAll / totalRevenueAll) * 100 : 0;
  const avgMarginPerUnit = totalUnitsSold > 0 ? totalMarginAll / totalUnitsSold : 0;
  // Kasavana & Smith Hurdle Rate: 70% of equal popularity share
  const hurdlePopularity = (100 / distinctCount) * 0.7;

  // 4. Classify each item into the 4 BCG quadrants
  let starCount = 0;
  let plowhorseCount = 0;
  let puzzleCount = 0;
  let dogCount = 0;
  let potentialProfitUplift = 0;

  const items: MenuEngineeringItem[] = [];

  for (const item of productAggMap.values()) {
    const totalCost = item.totalCost;
    const totalMargin = item.totalRevenue - totalCost;
    const unitMargin = item.qtySold > 0 ? totalMargin / item.qtySold : 0;
    const effectiveUnitPrice = item.qtySold > 0 ? item.totalRevenue / item.qtySold : item.unitPrice;
    const foodCostPercentage = item.totalRevenue > 0 ? (totalCost / item.totalRevenue) * 100 : 0;
    const popularityShare = totalUnitsSold > 0 ? (item.qtySold / totalUnitsSold) * 100 : 0;

    const classification = classifyMenuEngineeringQuadrant(
      popularityShare,
      hurdlePopularity,
      unitMargin,
      avgMarginPerUnit,
    );
    const { quadrant, quadrantLabelAr, recommendation } = classification;

    if (quadrant === 'star') {
      starCount++;
    } else if (quadrant === 'plowhorse') {
      plowhorseCount++;
      potentialProfitUplift += totalMargin * 0.15;
    } else if (quadrant === 'puzzle') {
      puzzleCount++;
      potentialProfitUplift += totalMargin * 0.2;
    } else {
      dogCount++;
    }

    items.push({
      productId: item.productId,
      productName: item.productName,
      categoryName: item.categoryName,
      qtySold: Math.round(item.qtySold * 100) / 100,
      unitPrice: money(effectiveUnitPrice),
      unitCost: money(item.qtySold > 0 ? totalCost / item.qtySold : 0),
      unitMargin: money(unitMargin),
      totalRevenue: money(item.totalRevenue),
      totalCost: money(totalCost),
      totalMargin: money(totalMargin),
      foodCostPercentage: Math.round(foodCostPercentage * 10) / 10,
      popularityShare: Math.round(popularityShare * 10) / 10,
      quadrant,
      quadrantLabelAr,
      recommendation,
    });
  }

  // Sort by totalMargin descending
  items.sort((a, b) => b.totalMargin - a.totalMargin);

  const summary: MenuEngineeringSummary = {
    totalItems: distinctCount,
    totalUnitsSold: Math.round(totalUnitsSold * 100) / 100,
    totalRevenue: money(totalRevenueAll),
    totalCost: money(totalCostAll),
    totalMargin: money(totalMarginAll),
    overallFoodCostPercentage: Math.round(overallFoodCostPct * 10) / 10,
    averageUnitMargin: money(avgMarginPerUnit),
    popularityHurdleRate: Math.round(hurdlePopularity * 10) / 10,
    starCount,
    plowhorseCount,
    puzzleCount,
    dogCount,
    potentialProfitUplift: money(potentialProfitUplift),
  };

  return { summary, items };
}
