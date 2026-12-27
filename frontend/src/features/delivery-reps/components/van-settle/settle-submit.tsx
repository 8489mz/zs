import React, { useState } from 'react';
import { Button } from '@/shared/ui/button';
import type { TFunction } from 'i18next';
import type { VanSettleTabProps } from './van-settle-types';
import type { VanStockItem } from '../../api/van-sales.api';

export interface SettleSubmitProps {
  unloadRemaining: boolean;
  onUnloadRemainingChange: (val: boolean) => void;
  nightStockApproved: boolean;
  setNightStockApproved: (v: boolean) => void;
  pinError: string;
  setPinError: (v: string) => void;
  onSubmitSettle: VanSettleTabProps['onSubmitSettle'];
  isSubmitting: boolean;
  countedStockMap: Record<number, string>;
  inventory: VanStockItem[];
  onOpenStockAudit?: () => void;
  t: TFunction;
}

export const SettleSubmit: React.FC<SettleSubmitProps> = ({
  unloadRemaining,
  onUnloadRemainingChange,
  nightStockApproved,
  setNightStockApproved,
  pinError,
  setPinError,
  onSubmitSettle,
  isSubmitting,
  countedStockMap,
  inventory,
  onOpenStockAudit,
  t,
}) => {
  // INV-VAN-REP-SELF-SETTLE-NO-PIN (user order 2026-12-03): the rep
  // settles alone — no supervisor PIN input and no PIN gate here. The
  // backend reads no PIN on the driver settle path; control is the
  // admin's post-close review.
  // INV-VAN-SETTLE-COUNT-CEILING (R10-P0-12): a counted qty above the
  // physical ceiling is refused by the server with 422 — the Confirm
  // button is disabled while any count is implausible, so the rep
  // corrects the count instead of clicking an enabled button that
  // only refuses afterwards. The click handler below keeps the same
  // check as a backstop. A cash shortage alone never disables
  // Confirm — the shortage settles as a pending custody charge.
  const [deferStockCount, setDeferStockCount] = useState(false);
  const implausible = inventory.filter((inv) => {
    const raw = countedStockMap[inv.productId];
    return (
      raw !== undefined &&
      raw !== '' &&
      inv.ceilingQty !== undefined &&
      inv.ceilingQty !== null &&
      Number.isFinite(Number(raw)) &&
      Number(raw) > Number(inv.ceilingQty)
    );
  });
  return (
    <>
        {/* Unload Remaining Inventory Checkbox */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '8px 10px',
            backgroundColor: '#f8fafc',
            borderRadius: '8px',
            border: '1px solid #e2e8f0',
          }}
        >
          <input
            type="checkbox"
            id="unloadCheck"
            checked={unloadRemaining}
            onChange={(e) => onUnloadRemainingChange(e.target.checked)}
            style={{ width: '16px', height: '16px', cursor: 'pointer', accentColor: '#170e5e' }}
          />
          <label htmlFor="unloadCheck" style={{ fontSize: '11.5px', fontWeight: 700, color: '#334155', cursor: 'pointer' }}>
            {t('delivery_reps.van_settle_tab.s52', "تفريغ البضاعة المتبقية في السيارة (")}{inventory.length} {t('delivery_reps.van_settle_tab.s53', "صنف) وإعادتها للمستودع تلقائياً")}
          </label>
        </div>

        {/* INV-VAN-REP-SELF-SETTLE-NO-PIN: the rep's own declaration to
        keep remaining stock in the van overnight. Shown only when
        stock would stay in the van (not unloading). Defaults off — the
        rep ticks it himself; without it the settlement is refused
        (NIGHT_STOCK_UNAPPROVED). The retention is reviewed after close. */}
        {!unloadRemaining && inventory.length > 0 && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '8px 10px',
              backgroundColor: '#fffbeb',
              borderRadius: '8px',
              border: '1px solid #fde68a',
            }}
          >
            <input
              type="checkbox"
              id="nightStockCheck"
              checked={nightStockApproved}
              onChange={(e) => setNightStockApproved(e.target.checked)}
              style={{ width: '16px', height: '16px', cursor: 'pointer', accentColor: '#170e5e' }}
            />
            <label htmlFor="nightStockCheck" style={{ fontSize: '11.5px', fontWeight: 700, color: '#92400e', cursor: 'pointer' }}>
              {t('delivery_reps.van_settle_tab.nightStockApprovalLabel', "إبقاء البضاعة المتبقية في السيارة لليوم التالي بإقرار المندوب (تُراجَع بعد الإغلاق)")}
            </label>
          </div>
        )}
        {/* INV-VAN-DEFERRED-STOCK-COUNT: close tonight on cash alone,
        goods stay in the vehicle, count tomorrow morning before any
        new load. Only while keeping stock (not unloading). */}
        {!unloadRemaining && inventory.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px', backgroundColor: '#eff6ff', borderRadius: '8px', border: '1px solid #bfdbfe' }}>
            <input
              type="checkbox"
              id="deferCountCheck"
              checked={deferStockCount}
              onChange={(e) => { setDeferStockCount(e.target.checked); if (e.target.checked) setNightStockApproved(true); }}
              style={{ width: '16px', height: '16px', cursor: 'pointer', accentColor: '#170e5e' }}
            />
            <label htmlFor="deferCountCheck" style={{ fontSize: '11.5px', fontWeight: 700, color: '#1e40af', cursor: 'pointer' }}>
              إغلاق اليوم على الكاش بس وتأجيل جرد البضاعة (تجرد في أي وقت، والتحميل فوقها شغال)
            </label>
          </div>
        )}
        {pinError && (
          <div
            style={{
              backgroundColor: '#fef2f2',
              border: '1px solid #fecaca',
              color: '#991b1b',
              padding: '6px 10px',
              borderRadius: '6px',
              fontSize: '11.5px',
              fontWeight: 700,
            }}
          >
            {pinError}
          </div>
        )}

        {/* Submit Settle Action */}
        <Button
          variant="primary"
          onClick={() => {
            if (inventory.length > 0 && !deferStockCount) {
              const uncounted = inventory.filter((inv) => {
                const raw = countedStockMap[inv.productId];
                return raw === undefined || raw === '' || Number.isNaN(Number(raw)) || Number(raw) < 0;
              });
              if (uncounted.length > 0) {
                onOpenStockAudit?.();
                setPinError(
                  `${t('delivery_reps.van_settle_tab.stockAuditIncompleteError', "يرجى إتمام جرد كافة أصناف السيارة أو الضغط على «مطابقة الكل دفترياً» قبل التصفية")} (${uncounted.length})`,
                );
                return;
              }
              // INV-VAN-SETTLE-COUNT-CEILING: `implausible` is
              // computed above the return (and gates the Confirm
              // button's disabled prop) — a counted qty above the
              // physical ceiling is refused by the server with 422,
              // so block the submit here first, naming the items,
              // so the rep corrects the count instead of sending
              // phantom units to be booked.
              if (implausible.length > 0) {
                onOpenStockAudit?.();
                setPinError(
                  `${t('delivery_reps.van_settle_tab.countCeilingExceededError', "العدد يتجاوز السقف المادي للسيارة (الرصيد الافتتاحي + المحمّل في الرحلة) — راجع العدّ الفعلي قبل التصفية: ")}${implausible
                    .map((inv) => `${inv.productName} (${t('delivery_reps.van_settle_tab.countCeilingExceededErrorCeiling', "السقف")} ${Number(inv.ceilingQty)})`)
                    .join('، ')}`,
                );
                return;
              }
            }
            setPinError('');

            const countedStockArray = deferStockCount
              ? undefined
              : inventory.map((inv) => ({
                  productId: inv.productId,
                  countedQty: Number(countedStockMap[inv.productId]),
                }));

            onSubmitSettle(
              countedStockArray,
              !unloadRemaining && (nightStockApproved || deferStockCount),
              deferStockCount && !unloadRemaining,
            );
          }}
          disabled={isSubmitting || (!deferStockCount && implausible.length > 0)}
          style={{
            backgroundColor: '#170e5e',
            color: '#ffffff',
            height: '40px',
            fontSize: '12.5px',
            fontWeight: 800,
            borderRadius: '8px',
          }}
        >
          {isSubmitting
            ? t('delivery_reps.van_settle_tab.s58', "جاري التصفية والتوريد...")
            : t('delivery_reps.van_settle_tab.s60', "تأكيد التصفية وإغلاق اليومية وتوريد الكاش")}
        </Button>
    </>
  );
};
