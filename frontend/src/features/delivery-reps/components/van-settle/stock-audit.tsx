import React from 'react';
import { PackageIcon } from '@/shared/components/icons/AppIcons';
import type { TFunction } from 'i18next';
import type { VanStockItem } from '../../api/van-sales.api';
import type { useStockAudit } from './use-stock-audit';

export interface StockAuditProps {
  audit: ReturnType<typeof useStockAudit>;
  inventory: VanStockItem[];
  t: TFunction;
  /** جرد أعمى: names only, counter starts 0, no expected qty. */
  isBlindCount?: boolean;
}

export const StockAudit: React.FC<StockAuditProps> = ({ audit, inventory, t, isBlindCount = false }) => {
  const {
    showStockAudit,
    setShowStockAudit,
    countedStockMap,
    stockAuditSearch,
    setStockAuditSearch,
    handleMatchAllStock,
    handleSetItemCount,
    filteredAuditInventory,
    stockAuditSummary,
  } = audit;
  return (
    <>
        {/* Interactive Physical Stock Audit Section */}
        {inventory && inventory.length > 0 && (
          <div
            style={{
              backgroundColor: '#ffffff',
              borderRadius: '10px',
              border: '1px solid #e2e8f0',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <PackageIcon size={16} color="#170e5e" />
                <span style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a' }}>
                  {t('delivery_reps.van_settle_tab.s37', "جرد وتدقيق بضاعة السيارة المتبقية (")}{inventory.length} {t('delivery_reps.van_settle_tab.s38', "صنف)")}
                </span>
                {!isBlindCount && stockAuditSummary.shortageCount > 0 && (
                  <span
                    style={{
                      backgroundColor: '#fee2e2',
                      color: '#b91c1c',
                      fontSize: '10.5px',
                      fontWeight: 800,
                      padding: '1px 6px',
                      borderRadius: '4px',
                      border: '1px solid #fca5a5',
                    }}
                  >
                    {t('delivery_reps.van_settle_tab.s39', "عجز")} {stockAuditSummary.shortageCount} {t('delivery_reps.van_settle_tab.s40', "صنف (-")}{stockAuditSummary.totalShortageCost.toFixed(2)} {t('delivery_reps.van_settle_tab.s41', "ج.م)")}
                  </span>
                )}
                {stockAuditSummary.implausibleItems.length > 0 && (
                  <span
                    style={{
                      backgroundColor: '#dc2626',
                      color: '#ffffff',
                      fontSize: '10.5px',
                      fontWeight: 800,
                      padding: '1px 6px',
                      borderRadius: '4px',
                      border: '1px solid #b91c1c',
                    }}
                  >
                    {t('delivery_reps.van_settle_tab.countCeilingExceededBadge', "تجاوز السقف المادي")} {stockAuditSummary.implausibleItems.length} {t('delivery_reps.van_settle_tab.countCeilingExceededBadgeSuffix', "صنف — راجع العدّ")}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setShowStockAudit(!showStockAudit)}
                style={{
                  background: 'none',
                  border: '1px solid #cbd5e1',
                  borderRadius: '6px',
                  padding: '3px 8px',
                  fontSize: '11px',
                  fontWeight: 700,
                  color: '#170e5e',
                  cursor: 'pointer',
                }}
              >
                {showStockAudit ? t('delivery_reps.van_settle_tab.s42', "إخفاء الجرد") : t('delivery_reps.van_settle_tab.s43', "بدء الجرد الفعلي")}
              </button>
            </div>

            {showStockAudit && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                marginTop: '4px',
              }}
            >
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                  <input
                    type="text"
                    value={stockAuditSearch}
                    onChange={(e) => setStockAuditSearch(e.target.value)}
                    placeholder={t('delivery_reps.van_settle_tab.s44', "بحث باسم الصنف أو الباركود...")}
                    style={{
                      flex: 1,
                      height: '32px',
                      borderRadius: '6px',
                      border: '1px solid #cbd5e1',
                      padding: '0 8px',
                      fontSize: '11.5px',
                      boxSizing: 'border-box',
                    }}
                  />
                  {!isBlindCount && (
                  <button
                    type="button"
                    onClick={handleMatchAllStock}
                    style={{
                      height: '32px',
                      padding: '0 8px',
                      backgroundColor: '#f1f5f9',
                      border: '1px solid #cbd5e1',
                      borderRadius: '6px',
                      fontSize: '10.5px',
                      fontWeight: 700,
                      color: '#170e5e',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t('delivery_reps.van_settle_tab.s45', "مطابقة الكل دفترياً")}
                  </button>
                  )}
                </div>

                {/* Items Grid */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '240px', overflowY: 'auto' }} className="thin-scrollbar">
                  {filteredAuditInventory.map((item) => {
                    const enteredStr = countedStockMap[item.productId];
                    const hasEntered = enteredStr !== undefined && enteredStr !== '';
                    const countedNum = hasEntered ? Number(enteredStr) : Number(item.qty);
                    const sysQty = Number(item.qty);
                    const isShort = hasEntered && countedNum < sysQty;
                    const isOver = hasEntered && countedNum > sysQty;
                    const isExact = hasEntered && countedNum === sysQty;
                    // INV-VAN-SETTLE-COUNT-CEILING: above the physical
                    // ceiling the count is refused by the server — the
                    // row turns blocking red here so the rep corrects
                    // it instead of submitting phantom units.
                    const isImplausible =
                      hasEntered &&
                      item.ceilingQty !== undefined &&
                      item.ceilingQty !== null &&
                      Number.isFinite(countedNum) &&
                      countedNum > Number(item.ceilingQty);

                    return (
                      <div
                        key={item.productId}
                        style={{
                          backgroundColor: isBlindCount ? '#f8fafc' : isImplausible ? '#fef2f2' : isShort ? '#fff5f5' : isOver ? '#f0f9ff' : '#f8fafc',
                          border: `1px solid ${!isBlindCount && isImplausible ? '#dc2626' : !isBlindCount && isShort ? '#fecaca' : !isBlindCount && isOver ? '#bae6fd' : '#e2e8f0'}`,
                          borderRadius: '8px',
                          padding: '6px 8px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a', lineHeight: 1.3, overflowWrap: 'anywhere' }}>
                            {item.productName}
                          </div>
                          <div style={{ fontSize: '10.5px', color: '#64748b', display: 'flex', gap: '6px', alignItems: 'center', whiteSpace: 'nowrap', overflow: 'hidden' }}>
                            {!isBlindCount && <span><b>{sysQty}</b></span>}
                            {item.barcode && <span>• {item.barcode}</span>}
                            {!isBlindCount && item.ceilingQty !== undefined && item.ceilingQty !== null && (
                              <span style={{ color: isImplausible ? '#b91c1c' : '#64748b', fontWeight: isImplausible ? 800 : 400 }}>
                                • {t('delivery_reps.van_settle_tab.countCeilingLabel', "الحد الأقصى:")} <b>{Number(item.ceilingQty)}</b>
                              </span>
                            )}
                          </div>
                          {!isBlindCount && isImplausible && (
                          <div
                            style={{
                              fontSize: '10px',
                              color: '#b91c1c',
                              fontWeight: 800,
                              marginTop: '2px',
                            }}
                          >
                              {t('delivery_reps.van_settle_tab.countCeilingExceededRow', "العدد يتجاوز السقف المادي للسيارة — راجع العدّ الفعلي؛ لا يمكن التصفية بهذا العدد.")}
                            </div>
                          )}
                        </div>

                        {/* Stepper with strict RTL Standard: [+] on right, [-] on left */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '3px',
                          order: 2,
                        }}
                      >
                          <button
                            type="button"
                            onClick={() => {
                              const cur = hasEntered ? Number(enteredStr) : isBlindCount ? 0 : sysQty;
                              handleSetItemCount(item.productId, String(cur + 1));
                            }}
                            style={{
                              width: '24px',
                              height: '24px',
                              borderRadius: '4px',
                              border: '1px solid #cbd5e1',
                              backgroundColor: '#ffffff',
                              fontWeight: 900,
                              fontSize: '13px',
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            +
                          </button>
                          <input
                            className="van-settle-count-qty"
                            type="text" inputMode="numeric"
                            min="0"
                            step="1"
                            value={enteredStr !== undefined ? enteredStr : ''}
                            placeholder={isBlindCount ? '0' : String(sysQty)}
                            onChange={(e) => handleSetItemCount(item.productId, e.target.value)}
                            style={{
                              width: '44px',
                              flex: '0 0 44px',
                              height: '24px',
                              borderRadius: '4px',
                              border: `1px solid ${!isBlindCount && isShort ? '#ef4444' : '#cbd5e1'}`,
                              textAlign: 'center',
                              fontSize: '12px',
                              fontWeight: 800,
                              boxSizing: 'border-box',
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const cur = hasEntered ? Number(enteredStr) : isBlindCount ? 0 : sysQty;
                              handleSetItemCount(item.productId, String(Math.max(0, cur - 1)));
                            }}
                            style={{
                              width: '24px',
                              height: '24px',
                              borderRadius: '4px',
                              border: '1px solid #cbd5e1',
                              backgroundColor: '#ffffff',
                              fontWeight: 900,
                              fontSize: '13px',
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            -
                          </button>
                        </div>

                        {/* Status Badge */}
                        <div style={{ width: '44px', textAlign: 'center', flexShrink: 0, order: 1 }}>
                          {isBlindCount ? (
                            <span style={{ fontSize: '10px', fontWeight: 800, color: hasEntered ? '#15803d' : '#94a3b8' }}>
                              {hasEntered ? 'تم العدّ' : 'قيد العدّ'}
                            </span>
                          ) : isImplausible ? (
                            <span style={{ fontSize: '10px', fontWeight: 800, color: '#ffffff', backgroundColor: '#dc2626', padding: '1px 4px', borderRadius: '4px', display: 'block' }}>
                              {t('delivery_reps.van_settle_tab.countCeilingExceededShort', "تجاوز السقف")}
                            </span>
                          ) : isShort ? (
                            <span style={{ fontSize: '10px', fontWeight: 800, color: '#b91c1c', backgroundColor: '#fee2e2', padding: '1px 4px', borderRadius: '4px', display: 'block' }}>
                              {t('delivery_reps.van_settle_tab.s47', "عجز")} {sysQty - countedNum}
                            </span>
                          ) : isOver ? (
                            <span style={{ fontSize: '10px', fontWeight: 800, color: '#0369a1', backgroundColor: '#e0f2fe', padding: '1px 4px', borderRadius: '4px', display: 'block' }}>
                              +{countedNum - sysQty}
                            </span>
                          ) : isExact ? (
                            <span style={{ fontSize: '10px', fontWeight: 800, color: '#15803d', backgroundColor: '#dcfce7', padding: '1px 4px', borderRadius: '4px', display: 'block' }}>
                              {t('delivery_reps.van_settle_tab.s48', "مطابق")}
                            </span>
                          ) : (
                            <span style={{ fontSize: '10px', color: '#94a3b8' }}>قيد العدّ</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* INV-VAN-SELF-SETTLE-PIN-REQUIRED: the rep-side
                charge/waive checkbox is removed — the rep never decides
                whether his own stock shortage is charged to him or
                waived. A shortage now stays pending on the rep until a
                supervisor settles or waives it from the admin side. */}
              </div>
            )}
          </div>
        )}
    </>
  );
};
