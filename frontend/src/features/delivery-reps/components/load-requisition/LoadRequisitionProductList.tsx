import { useTranslation } from 'react-i18next';
import type { Dispatch, SetStateAction } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { PlusIcon } from '@/shared/components/icons/AppIcons';
import type { DriverAvailableProduct } from '../../hooks/useDriverLoadRequisition';
import {CompactStepper, type RequisitionLineItem} from './LoadRequisitionTypes';
import {
  baseLoadUnit,
  extraLoadUnit,
  formatLoadAvailableQty,
  formatLoadRequestedQty,
  loadUnitAddLabel,
  orderedLoadUnits,
  type LoadUnit,
} from './loadUnitDisplay';
import { exactBaseQty } from '@/shared/utils/unit-base-qty';

export interface LoadRequisitionProductListProps {
  items: DriverAvailableProduct[];
  lines: RequisitionLineItem[];
  handleUpdateProductUnits: (
    product: DriverAvailableProduct,
    targetCartons: number,
    targetPieces: number,
    chosenUnit?: { name: string; multiplier: number },
  ) => void;
  handleCatalogAdd: (product: DriverAvailableProduct) => void;
  handleCartonIncrement: (
    product: DriverAvailableProduct,
    currentCartons: number,
    currentPieces: number,
  ) => void;
  handleCartonDecrement: (
    product: DriverAvailableProduct,
    currentCartons: number,
    currentPieces: number,
  ) => void;
  handlePieceIncrement: (
    product: DriverAvailableProduct,
    currentCartons: number,
    currentPieces: number,
  ) => void;
  handlePieceDecrement: (
    product: DriverAvailableProduct,
    currentCartons: number,
    currentPieces: number,
  ) => void;
  handleSingleIncrement: (product: DriverAvailableProduct, currentQty: number) => void;
  handleSingleDecrement: (product: DriverAvailableProduct, currentQty: number) => void;
  isMobile: boolean;
  outOfStockCount: number;
  showOutOfStock: boolean;
  setShowOutOfStock: Dispatch<SetStateAction<boolean>>;
}

export function LoadRequisitionProductList({
  items,
  lines,
  handleUpdateProductUnits,
  handleCatalogAdd,
  handleCartonIncrement,
  handleCartonDecrement,
  handlePieceIncrement,
  handlePieceDecrement,
  handleSingleIncrement,
  handleSingleDecrement,
  isMobile,
  outOfStockCount,
  showOutOfStock,
  setShowOutOfStock,
}: LoadRequisitionProductListProps) {
  const { t } = useTranslation();
  if (items.length === 0) {
    return (
      <div
        style={{
          backgroundColor: '#ffffff',
          borderRadius: '10px',
          border: '1px solid #e2e8f0',
          padding: '30px 14px',
          textAlign: 'center',
          color: '#64748b',
          fontSize: '12px',
        }}
      >
        <span>{t('delivery_reps.driver_new_load_requisition_view.s9', "لا توجد أصناف متوفرة حالياً بالبحث أو القسم المحدد بالمخزن.")}</span>
        {outOfStockCount > 0 && !showOutOfStock && (
          <div style={{ marginTop: '8px' }}>
            <button
              type="button"
              onClick={() => setShowOutOfStock(true)}
              style={{
                background: 'none',
                border: 'none',
                color: '#170e5e',
                fontWeight: 700,
                fontSize: '12px',
                cursor: 'pointer',
                textDecoration: 'underline',
              }}
            >
              {t('delivery_reps.driver_new_load_requisition_view.s10', "عرض الأصناف غير المتوفرة (")}{outOfStockCount})
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fill, minmax(340px, 1fr))',
        gap: '10px',
      }}
    >
      {items.map((prod) => {
        const availQty = prod.availableQty ?? prod.totalStock;
        const isOutOfStock = availQty <= 0;
        // Current chosen quantity in lines
        const lineItem = lines.find((l) => Number(l.productId) === prod.id);
        // Sale-default unit first, then the other unit — order and
        // labels come from the item's imported units, never fixed.
        const units = orderedLoadUnits(prod);
        const baseUnit = baseLoadUnit(units);
        const primaryUnit = units[0];
        const secondaryUnit = units[1];
        const packagingUnits = units.filter((unit) => !unit.isBaseUnit && unit.multiplier > 1);
        const effectiveUnit = lineItem?.packagingUnit || extraLoadUnit(units);
        const mult = effectiveUnit?.multiplier || 1;
        const isCartonItem = Boolean(effectiveUnit && mult > 1);
        const totalChosen = lineItem ? lineItem.qty : 0;
        const currentCartons = lineItem?.cartons ?? (isCartonItem ? Math.floor(totalChosen / mult) : 0);
        const currentPieces = lineItem?.pieces ?? (isCartonItem ? totalChosen % mult : totalChosen);
        const addOneUnit = (unit: LoadUnit) => {
          if (unit.isBaseUnit) {
            handleUpdateProductUnits(prod, 0, 1, effectiveUnit);
          } else {
            handleUpdateProductUnits(prod, 1, 0, unit);
          }
        };

        return (
          <div
            key={prod.id}
            style={{
              border: `1px solid ${totalChosen > 0 ? '#a5b4fc' : '#e2e8f0'}`,
              borderRadius: '11px',
              padding: '11px 13px',
              backgroundColor: totalChosen > 0 ? '#f8faff' : isOutOfStock ? '#f8fafc' : '#ffffff',
              opacity: isOutOfStock && totalChosen === 0 ? 0.68 : 1,
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px',
              boxShadow: '0 1px 2px rgba(15, 23, 42, 0.03)',
              transition: 'border-color 0.15s ease',
            }}
          >
            {/* Row 1: Prominent Product Name + Subtle Category/Supplier Pill */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
              <span style={{ fontWeight: 800, fontSize: '14px', color: '#0f172a', lineHeight: 1.35 }}>
                {prod.name}
              </span>
              <span
                style={{
                  fontSize: '10px',
                  fontWeight: 600,
                  backgroundColor: '#f8fafc',
                  color: '#64748b',
                  border: '1px solid #e2e8f0',
                  padding: '2px 7px',
                  borderRadius: '999px',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                {prod.supplierName || t('delivery_reps.driver_new_load_requisition_view.s11', "الشركة العامة")}
              </span>
            </div>

            {/* Row 2: Prominent Price, FEFO Expiry & Clear Warehouse Stock */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span className="van-hub-num" style={{ color: '#170e5e', fontWeight: 800, fontSize: '14px' }}>
                  {prod.retailPrice.toFixed(2)} <CurrencySymbol />
                </span>
                {prod.expiryStatus === 'expired' && (
                  <span style={{ fontSize: '10px', backgroundColor: '#fee2e2', color: '#b91c1c', border: '1px solid #fecaca', padding: '1px 6px', borderRadius: '5px', fontWeight: 700 }}>
                    {t('delivery_reps.driver_new_load_requisition_view.s13', "منتهي الصلاحية (")}{prod.earliestExpiryDate})
                  </span>
                )}
                {prod.expiryStatus === 'near_expiry' && (
                  <span style={{ fontSize: '10px', backgroundColor: '#fef3c7', color: '#b45309', border: '1px solid #fde68a', padding: '1px 6px', borderRadius: '5px', fontWeight: 700 }}>
                    {t('delivery_reps.driver_new_load_requisition_view.s14', "قريب الانتهاء (")}{prod.daysToExpiry} {t('delivery_reps.driver_new_load_requisition_view.s15', "يوم)")}
                  </span>
                )}
                {prod.expiryStatus === 'valid' && prod.earliestExpiryDate && (
                  <span style={{ fontSize: '10px', backgroundColor: '#f1f5f9', color: '#475569', padding: '1px 6px', borderRadius: '5px', fontWeight: 600 }}>
                    {t('delivery_reps.driver_new_load_requisition_view.s16', "صلاحية:")} {prod.earliestExpiryDate}
                  </span>
                )}
              </div>

              <span
                className="van-hub-num"
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  color: !isOutOfStock ? '#15803d' : '#dc2626',
                  backgroundColor: !isOutOfStock ? '#f0fdf4' : '#fef2f2',
                  border: `1px solid ${!isOutOfStock ? '#bbf7d0' : '#fecaca'}`,
                  padding: '2px 8px',
                  borderRadius: '6px',
                  whiteSpace: 'nowrap',
                }}
              >
                {!isOutOfStock ? (
                  formatLoadAvailableQty(availQty, units)
                ) : (
                  t('delivery_reps.driver_new_load_requisition_view.s18', "نافد من المخزن")
                )}
              </span>
            </div>

            {prod.pendingHolds && prod.pendingHolds.length > 0 && (
              <div style={{ fontSize: '10.5px', color: '#92400e' }}>
                {t('delivery_reps.driver_new_load_requisition_view.s19', "طلبات تحميل معلقة على نفس المخزون:")} {prod.pendingHolds.map((h) => `#${h.docNo} (${h.qty})`).join('، ')}
              </div>
            )}

            {/* Money-5: the three labelled numbers + the holding orders, so a drop in the available number reads as reserved stock, not vanished stock. */}
            {(prod.reservedQty ?? 0) > 0 && (
              <div style={{ fontSize: '10.5px', color: '#64748b', lineHeight: 1.5 }}>
                المخزون: {prod.onHandQty ?? prod.totalStock} • محجوز: {prod.reservedQty} • المتاح: {availQty} {prod.unit}
                {prod.reservedHolds && prod.reservedHolds.length > 0 && (
                  <span style={{ color: '#92400e' }}>
                    {' — '}محجوز لـ: {prod.reservedHolds.map((h) => `${h.docNo} (${h.qty})`).join('، ')}
                  </span>
                )}
              </div>
            )}

            {packagingUnits.length > 1 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                {packagingUnits.map((u) => {
                  const active = effectiveUnit?.name === u.name && effectiveUnit?.multiplier === u.multiplier;
                  return (
                    <button
                      key={`${u.name}-${u.multiplier}`}
                      type="button"
                      disabled={isOutOfStock}
                      onClick={() => {
                        const total = lineItem ? lineItem.qty : 0;
                        if (total > 0) {
                          handleUpdateProductUnits(prod, Math.floor(total / u.multiplier), total % u.multiplier, u);
                        } else {
                          handleUpdateProductUnits(prod, 1, 0, u);
                        }
                      }}
                      style={{
                        border: `1px solid ${active ? '#170e5e' : '#cbd5e1'}`,
                        backgroundColor: active ? '#170e5e' : '#f8fafc',
                        color: active ? '#ffffff' : '#334155',
                        borderRadius: '999px',
                        padding: '2px 8px',
                        fontSize: '10.5px',
                        fontWeight: 800,
                        cursor: isOutOfStock ? 'not-allowed' : 'pointer',
                      }}
                    >
                      {u.name} ×{u.multiplier}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Row 3: Action / Steppers (Uniform compact buttons — never stretched full-width) */}
            <div style={{ display: 'flex', justifyContent: 'flex-start', alignItems: 'center', marginTop: '2px', borderTop: '1px solid #f1f5f9', paddingTop: '7px' }}>
              {totalChosen === 0 ? (
                secondaryUnit ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', width: '100%' }}>
                    <button
                      type="button"
                      onClick={() => addOneUnit(primaryUnit)}
                      disabled={isOutOfStock}
                      style={{
                        minWidth: '94px',
                        backgroundColor: !isOutOfStock ? '#170e5e' : '#f1f5f9',
                        color: !isOutOfStock ? '#ffffff' : '#94a3b8',
                        border: 'none',
                        borderRadius: '7px',
                        padding: '0 12px',
                        fontSize: '12px',
                        fontWeight: 700,
                        cursor: !isOutOfStock ? 'pointer' : 'not-allowed',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '4px',
                        height: '30px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <PlusIcon size={12} />
                      <span>{loadUnitAddLabel(primaryUnit)}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => addOneUnit(secondaryUnit)}
                      disabled={isOutOfStock}
                      style={{
                        minWidth: '94px',
                        backgroundColor: '#eef2ff',
                        color: !isOutOfStock ? '#170e5e' : '#94a3b8',
                        border: '1px solid #c7d2fe',
                        borderRadius: '7px',
                        padding: '0 11px',
                        fontSize: '11.5px',
                        fontWeight: 700,
                        cursor: !isOutOfStock ? 'pointer' : 'not-allowed',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '4px',
                        height: '30px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <PlusIcon size={11} color="#170e5e" />
                      <span>{loadUnitAddLabel(secondaryUnit)}</span>
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleCatalogAdd(prod)}
                    disabled={isOutOfStock}
                    style={{
                      minWidth: '94px',
                      backgroundColor: !isOutOfStock ? '#170e5e' : '#f1f5f9',
                      color: !isOutOfStock ? '#ffffff' : '#94a3b8',
                      border: 'none',
                      borderRadius: '7px',
                      padding: '0 12px',
                      fontSize: '12px',
                      fontWeight: 700,
                      cursor: !isOutOfStock ? 'pointer' : 'not-allowed',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '4px',
                      height: '30px',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <PlusIcon size={12} />
                    <span>{loadUnitAddLabel(primaryUnit)}</span>
                  </button>
                )
              ) : isCartonItem ? (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                  <span style={{ fontSize: '11px', fontWeight: 800, color: '#170e5e' }}>
                    {formatLoadRequestedQty(totalChosen, units)}
                  </span>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                      flexDirection: primaryUnit.isBaseUnit ? 'row-reverse' : 'row',
                    }}
                  >
                    <CompactStepper
                      value={currentCartons}
                      unitLabel={effectiveUnit?.name || baseUnit.name}
                      onIncrement={() => handleCartonIncrement(prod, currentCartons, currentPieces)}
                      onDecrement={() => handleCartonDecrement(prod, currentCartons, currentPieces)}
                      onChange={(val) => handleUpdateProductUnits(prod, val, currentPieces)}
                      disabledDecrement={currentCartons <= 0}
                      // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: the carton
                      // stepper stops at the available qty — a carton
                      // more would need pieces the warehouse cannot load.
                      max={availQty > 0 ? Math.floor((availQty - currentPieces) / mult) : undefined}
                      disabledIncrement={availQty > 0 && currentCartons >= Math.floor((availQty - currentPieces) / mult)}
                      height="28px"
                      inputWidth="32px"
                    />
                    <span style={{ fontWeight: 800, color: '#94a3b8', fontSize: '11px' }}>+</span>
                    <CompactStepper
                      value={currentPieces}
                      unitLabel={baseUnit.name}
                      onIncrement={() => handlePieceIncrement(prod, currentCartons, currentPieces)}
                      onDecrement={() => handlePieceDecrement(prod, currentCartons, currentPieces)}
                      onChange={(val) => handleUpdateProductUnits(prod, currentCartons, val)}
                      disabledDecrement={currentPieces <= 0}
                      max={availQty > 0 ? availQty - exactBaseQty(currentCartons, mult) : undefined}
                      disabledIncrement={availQty > 0 && currentPieces >= availQty - exactBaseQty(currentCartons, mult)}
                      height="28px"
                      inputWidth="32px"
                    />
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                  <span style={{ fontSize: '11px', fontWeight: 800, color: '#170e5e' }}>
                    {t('delivery_reps.driver_new_load_requisition_view.s27', "القيمة:")} {(totalChosen * prod.retailPrice).toFixed(2)} <CurrencySymbol />
                  </span>
                  <CompactStepper
                    value={totalChosen}
                    unitLabel={baseUnit.name}
                    isDecimal={Boolean(prod.isWeight)}
                    step={prod.isWeight ? 0.5 : 1}
                    min={0}
                    // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: the stepper
                    // stops at the available qty for this warehouse.
                    max={availQty > 0 ? availQty : undefined}
                    onIncrement={() => handleSingleIncrement(prod, totalChosen)}
                    onDecrement={() => handleSingleDecrement(prod, totalChosen)}
                    onChange={(val) => handleUpdateProductUnits(prod, 0, val)}
                    disabledDecrement={totalChosen <= 0}
                    disabledIncrement={availQty > 0 && totalChosen >= availQty}
                    height="28px"
                    inputWidth={prod.isWeight ? '44px' : '36px'}
                  />
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
