import { escapeHtml } from '../../../common/utils/escape-html';
import type {
  ExternalPurchaseItem,
  ImminentOutItem,
  SmartReplenishmentPlanResult,
  WarehouseTripItem,
  WarehouseTripPlan,
} from '../../../common/utils/smart-replenishment.engine';
import { formatMoneyDisplay, headerLines, type FormatAlertContext } from './owner-alert-formatter.engine';
import type { OwnerAlertRecipientRole } from './owner-alert-prefs.engine';

export const TELEGRAM_MAX_HTML_CHARS = 4_000;

function money(amount: number, ctx: FormatAlertContext): string {
  return formatMoneyDisplay(amount, ctx.currencySymbol, ctx.moneyDigits);
}

function formatRunway(days: number | null, hours: number | null): string {
  if (days === null) return '—';
  if (days <= 0) return 'نفد';
  if (days < 2 && hours !== null) return `${hours} ساعة`;
  return `${days} يوم`;
}

function formatCartonSuffix(item: WarehouseTripItem): string {
  if (item.cartonsCount && item.cartonName && item.cartonMultiplier && item.cartonMultiplier > 1) {
    return ` (${item.cartonsCount} ${escapeHtml(item.cartonName)})`;
  }
  return '';
}

function formatRemainingItemsAr(remaining: number, kind?: 'urgent' | 'co_load'): string {
  const n = Math.max(1, Math.trunc(remaining));
  if (kind === 'urgent') {
    if (n === 1) return 'صنف عاجل آخر';
    if (n === 2) return 'صنفان عاجلان آخران';
    if (n <= 10) return `${n} أصناف عاجلة أخرى`;
    return `${n} صنفاً آخر (عاجل)`;
  }
  if (kind === 'co_load') {
    if (n === 1) return 'صنف Co-Load آخر';
    if (n === 2) return 'صنفان Co-Load آخران';
    if (n <= 10) return `${n} أصناف Co-Load أخرى`;
    return `${n} صنفاً آخر (Co-Load)`;
  }
  if (n === 1) return 'صنف آخر';
  if (n === 2) return 'صنفان آخران';
  if (n <= 10) return `${n} أصناف أخرى`;
  return `${n} صنفاً آخر`;
}

/**
 * Splits structured HTML blocks cleanly at block boundaries (e.g. per warehouse)
 * so no Telegram message ever exceeds 4096 chars or splits an HTML tag in half.
 */
export function splitBlocksToTelegramMessages(
  header: string,
  blocks: readonly string[],
  maxChars = TELEGRAM_MAX_HTML_CHARS,
): string[] {
  if (blocks.length === 0) return [];
  const limit = Math.max(400, Math.min(4096, maxChars));
  const messages: string[] = [];
  let current = header;

  for (const block of blocks) {
    const candidate = `${current}\n\n${block}`;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    if (current !== header) {
      messages.push(current);
      current = `${header}\n<i>(تتمة)</i>`;
    }
    const afterReset = `${current}\n\n${block}`;
    if (afterReset.length <= limit) {
      current = afterReset;
    } else {
      // Single block itself exceeded limit -> split cleanly on line boundaries
      const lines = block.split('\n');
      for (const line of lines) {
        const nextLine = `${current}\n${line}`;
        if (nextLine.length <= limit) {
          current = nextLine;
        } else {
          if (current !== header) messages.push(current);
          current = `${header}\n<i>(تتمة)</i>\n${line}`;
        }
      }
    }
  }

  if (current !== header) {
    messages.push(current);
  }
  return messages;
}

/**
 * Formats a single warehouse pickup block. STRICTLY omits all costs, prices, and supplier names
 * so it is 100% safe for `warehouse_keeper` as well as `owner`.
 */
function formatWarehouseTripBlock(trip: WarehouseTripPlan, maxItemsPerSection = 10): string {
  const lines: string[] = [
    `<b>🏭 المخزن: ${escapeHtml(trip.sourceWarehouseName)}</b> ⬅️ <b>${escapeHtml(trip.targetShopLocationName)}</b>`,
  ];

  if (trip.urgentItems.length > 0) {
    lines.push('🔴 <b>أصناف عاجلة (سحب فوري):</b>');
    trip.urgentItems.slice(0, maxItemsPerSection).forEach((item, idx) => {
      const runway = formatRunway(item.shopDaysOfCover, item.shopHoursOfCover);
      const splitTag = item.isSplitAcrossWarehouses ? ' [مقسّم بين مخزنين]' : '';
      const coverTag = item.coversDays !== null ? ` (تغطي ${item.coversDays} يوم)` : '';
      lines.push(
        `${idx + 1}. <b>${escapeHtml(item.productName)}</b> — بالمحل: <b>${item.shopAvailQty}</b> (${runway}) | متاح بالمخزن: ${item.sourceAvailQty} ← اسحب <b>${item.suggestedQty}</b>${formatCartonSuffix(item)}${coverTag}${splitTag}`,
      );
    });
    if (trip.urgentItems.length > maxItemsPerSection) {
      lines.push(
        `<i>… و${formatRemainingItemsAr(trip.urgentItems.length - maxItemsPerSection, 'urgent')} من نفس المخزن</i>`,
      );
    }
  }

  if (trip.coLoadItems.length > 0) {
    lines.push('🟡 <b>بالمرة من نفس المخزن (Co-Load — يكفي 2–3 أيام):</b>');
    trip.coLoadItems.slice(0, maxItemsPerSection).forEach((item, idx) => {
      const runway = formatRunway(item.shopDaysOfCover, item.shopHoursOfCover);
      const coverTag = item.coversDays !== null ? ` (تغطي ${item.coversDays} يوم)` : '';
      lines.push(
        `${idx + 1}. ${escapeHtml(item.productName)} — بالمحل: ${item.shopAvailQty} (${runway}) | متاح: ${item.sourceAvailQty} ← ضم <b>${item.suggestedQty}</b>${formatCartonSuffix(item)}${coverTag}`,
      );
    });
    if (trip.coLoadItems.length > maxItemsPerSection) {
      lines.push(`<i>… و${formatRemainingItemsAr(trip.coLoadItems.length - maxItemsPerSection, 'co_load')}</i>`);
    }
  }

  return lines.join('\n');
}

function formatPurchaseSectionBlock(
  items: readonly ExternalPurchaseItem[],
  ctx: FormatAlertContext,
  limit = 10,
): string {
  const lines: string[] = [`<b>🛒 مطلوب طلب شراء من المورد (${items.length} صنف — نقص إجمالي):</b>`];
  items.slice(0, limit).forEach((item, idx) => {
    const runway = item.daysRemaining === null ? '—' : item.daysRemaining <= 0 ? 'نفد' : `${item.daysRemaining} يوم`;
    const poTag = item.incomingPoQty > 0 ? ` | قيد التوريد: ${item.incomingPoQty}` : '';
    const supplierPart = item.supplierId ? `المورد: ${escapeHtml(item.supplierName)}` : 'المورد: غير محدد';
    const costPart = item.unitCost > 0 ? ` | آخر تكلفة: ${money(item.unitCost, ctx)}` : '';
    lines.push(
      `${idx + 1}. <b>${escapeHtml(item.productName)}</b> — متبقي: <b>${item.currentOperationalStock}</b> (الحد ${item.minStock} | يكفي: ${runway}${poTag})\n   مقترح شراء: <b>${item.suggestedQty}</b> | ${supplierPart}${costPart}`,
    );
  });
  if (items.length > limit) {
    lines.push(`<i>… و${formatRemainingItemsAr(items.length - limit)} بصفحة إعادة الطلب (/purchases/reorder)</i>`);
  }
  return lines.join('\n');
}

function formatImminentSectionBlock(items: readonly ImminentOutItem[], limit = 10): string {
  const lines: string[] = [`<b>⏳ نواقص وشيكة النفاد (${items.length} صنف حسب معدل السحب):</b>`];
  items.slice(0, limit).forEach((item, idx) => {
    const runway = formatRunway(item.daysRemaining, item.hoursRemaining);
    lines.push(
      `${idx + 1}. <b>${escapeHtml(item.productName)}</b> — إجمالي متاح: ${item.operationalStock} | سحب: ${item.dailyVelocity}/يوم ← يكفي <b>${runway}</b>`,
    );
  });
  if (items.length > limit) {
    lines.push(`<i>… و${formatRemainingItemsAr(items.length - limit)}</i>`);
  }
  return lines.join('\n');
}

export interface StockFormatSections {
  includeReplenish: boolean;
  includePurchase: boolean;
  includeImminent: boolean;
}

/**
 * Formats scheduled or on-demand Smart Stock Radar messages tailored strictly to recipient role:
 * - `warehouse_keeper`: ONLY warehouse pickup blocks (ZERO prices/costs/suppliers).
 * - `purchasing_officer`: ONLY purchase & imminent blocks (ZERO warehouse internal transfer details if not wanted, ZERO sales/cash).
 * - `owner`: all enabled sections cleanly split to <= 4096 chars.
 */
export function formatSmartStockMessages(
  plan: SmartReplenishmentPlanResult,
  ctx: FormatAlertContext,
  role: OwnerAlertRecipientRole,
  sections: StockFormatSections,
  options?: { isInstantQuery?: boolean; maxItems?: number },
): string[] {
  const maxItems = options?.maxItems ?? 10;
  const blocks: string[] = [];

  const allowReplenish = role !== 'purchasing_officer' && sections.includeReplenish;
  const allowPurchase = role !== 'warehouse_keeper' && sections.includePurchase;
  const allowImminent = role !== 'warehouse_keeper' && sections.includeImminent;

  if (allowReplenish && plan.warehouseTrips.length > 0) {
    for (const trip of plan.warehouseTrips) {
      blocks.push(formatWarehouseTripBlock(trip, maxItems));
    }
  }

  if (allowPurchase && plan.externalPurchases.length > 0) {
    blocks.push(formatPurchaseSectionBlock(plan.externalPurchases, ctx, maxItems));
  }

  if (allowImminent && plan.imminentWatch.length > 0) {
    blocks.push(formatImminentSectionBlock(plan.imminentWatch, maxItems));
  }

  const title =
    role === 'warehouse_keeper'
      ? '📦 كشف التحميل الداخلي (المخازن ← المحل)'
      : role === 'purchasing_officer'
        ? '🛒 تقرير النواقص وطلبات المشتريات'
        : '📦 رادار المخزون والإمداد الذكي';
  const header = headerLines(title, ctx).join('\n');

  if (plan.untrackedInventoryMode) {
    if (!options?.isInstantQuery) return [];
    return [
      [
        header,
        '',
        'ℹ️ <b>المنشأة تعمل حالياً بدون أرصدة مخزنية مسجلة (أو بنظام البيع بالسالب).</b>',
        'ستعمل تنبيهات النواقص والإمداد الذكي تلقائياً بمجرد إدخال أرصدة أول المدة أو فواتير المشتريات أو حدود الطلب للأصناف.',
      ].join('\n'),
    ];
  }

  if (blocks.length === 0) {
    if (!options?.isInstantQuery) return [];
    const emptyMsg =
      role === 'warehouse_keeper'
        ? 'لا توجد أصناف تحتاج سحباً من المخازن للمحل حالياً.'
        : 'رصيد الأصناف مستقر ولا توجد نواقص أو أوامر شراء عاجلة حالياً.';
    return [`${header}\n\n✅ ${emptyMsg}`];
  }

  return splitBlocksToTelegramMessages(header, blocks);
}

/**
 * Formats fast 30-min zero-stock alert when a shop shelf hits 0 while a reserve warehouse has stock,
 * automatically bundling Co-Load items from the same triggered warehouse.
 * Redacted (zero prices/suppliers) so it is safe for both `owner` and `warehouse_keeper`.
 */
export function formatFastZeroStockAlert(
  trip: WarehouseTripPlan,
  zeroUrgentItems: readonly WarehouseTripItem[],
  ctx: FormatAlertContext,
): string[] {
  if (zeroUrgentItems.length === 0) return [];
  const narrowedTrip: WarehouseTripPlan = {
    ...trip,
    urgentItems: [...zeroUrgentItems],
    totalItemsCount: zeroUrgentItems.length + trip.coLoadItems.length,
    totalSuggestedQty:
      zeroUrgentItems.reduce((s, i) => s + i.suggestedQty, 0) +
      trip.coLoadItems.reduce((s, i) => s + i.suggestedQty, 0),
  };
  const header = headerLines('🚨 تنبيه سريع: نفاد صنف من المحل (متاح بالمخزن)', ctx).join('\n');
  return splitBlocksToTelegramMessages(header, [formatWarehouseTripBlock(narrowedTrip, 10)]);
}
