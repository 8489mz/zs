import { useState, memo } from 'react';
import { useTranslation } from 'react-i18next';
import { useCachedT } from '@/features/pos/lib/cached-t';
import { formatCurrency, formatCurrencyWithCode } from '@/lib/format';
import { FileTextIcon, LockIcon, TagIcon, SmartphoneIcon } from '@/shared/components/icons/AppIcons';
import { PosLineSerialEntry } from './PosLineSerialEntry';
import { ProductIcon } from '@/shared/components/icons/product-svg-catalog';
import { calcCartLineDiscount, calcCartLineNetTotal, calcCartLineTotal, calcModifiersTotal } from '@/features/pos/lib/pos-modifier-totals';
import { findInvertedBaseUnit, unitSizeRank } from '@/shared/utils/unit-name';

export const PosCartItemRow = memo(function PosCartItemRow({
  item,
  product,
  index,
  isSelected,
  isRecent,
  otherLinesQtyInUnit = 0,
  allowItemNotes,
  allowItemModifiers,
  isRestaurant,
  isMobile,
  showUnitPriceHint,
  lockManualWeightedEdit,
  allowNegativeStockSales,
  registerRowRef,
  onSelectLine,
  onEditProduct,
  _onItemNoteChange: _unusedNoteChange,
  onOpenItemNotes,

  onItemSeatChange,
  onItemModifiersClick,
  onQtyChange,
  onLineDiscountChange,
  onLineUnitChange,
  canApplyDiscount,
  onChangeLineQtyByDelta,
  onAddLineSerial,
  onRemoveLineSerial,
  onRemoveItem,
  onFocusBarcodeEntry,
}: any) {
  const __t = useCachedT();
  const t = useCachedT();
  /* Interpolated strings (unit names inside the sentence) go through
   * the plain translator — the cached wrapper only serves bare
   * key/default lookups. */
  const { t: tWithVars } = useTranslation();
  /* INV-POS-LINE-DISCOUNT: the row shows the NET line total (gross
   * minus the line's own discount) — the gross figure would leave the
   * visible rows summing above the shown total. */
  const lineTotal = calcCartLineNetTotal(item);
  const lineDiscount = calcCartLineDiscount(item);
  const [isEditingDiscount, setIsEditingDiscount] = useState(false);
  const [draftQty, setDraftQty] = useState<string | null>(null);
  const hasLineDiscount = lineDiscount > 0;
  /* R5-A (INV-REST-TOTALS-TRUTH-2, M19): the line total already
   * includes modifiers (R-B8), but the price column and the per-unit
   * hint showed the bare base price — the unit price a modifier sale
   * actually charges is base + modifiers. */
  const effectiveUnitPrice = Number(item.price || 0) + calcModifiersTotal(item.modifiers);
  const itemCode = String(item.itemCode || '').trim();
  const isWeightedLine = item.isWeighted === true;
  const isScaleBarcodeLine = isWeightedLine && Boolean(
    String(item.sourceBarcode || '').trim() ||
    (Array.isArray(item.quantityChunks) && item.quantityChunks.length > 0),
  );
  const isWeightedQtyLocked = isScaleBarcodeLine || (isWeightedLine && Boolean(lockManualWeightedEdit));
  const minQty = isWeightedLine ? 0.001 : 1;
  const isAtMinQty = Number(item.qty || minQty) <= minQty;
  const isServiceOrBom = product?.itemType === 'service' || Boolean(product?.hasBom || product?.has_bom);
  /* INV-POS-LINE-UNIT-PICKER: the unit picker shows only where the
   * switch can actually run — a multi-unit product, a plain line
   * (no weight, no combo instance, no serials, no per-line discount).
   * It only selects a unit; the price comes from the product's unit
   * factor and is never typed or edited. */
  const saleUnits = product?.units || [];
  /* R11 D2: on inverted base data (carton base, bottle extra) the
   * smaller-than-base options are disabled in the picker — the
   * domain guard refuses them anyway, and the picker must not
   * offer a switch that can only fail. Units at or above the base
   * rank and unknown names stay selectable. A disabled option is
   * never silent: the reason (base unit is larger, sale by the
   * smaller unit waits on corrected unit data) shows as visible
   * helper text under the picker and as the title of the picker
   * and of each disabled option. */
  const invertedBase = findInvertedBaseUnit(saleUnits);
  const invertedBaseRank = invertedBase ? unitSizeRank(invertedBase.base.name) : null;
  const isSmallerThanBase = (unit: any) => {
    if (invertedBaseRank === null) return false;
    const rank = unitSizeRank(unit?.name);
    return rank !== null && rank < invertedBaseRank;
  };
  const smallerThanBaseUnits = saleUnits.filter(isSmallerThanBase);
  const smallerThanBaseReason = (unitNames: string) => (invertedBase
    ? tWithVars('pos.unit_smaller_than_base_hint', {
      defaultValue: 'الوحدة الأساسية "{{base}}" أكبر من "{{unit}}" — لا يمكن البيع بـ"{{unit}}" حتى تُصحَّح بيانات الوحدات (اجعل أصغر وحدة هي الأساسية).',
      base: invertedBase.base.name,
      unit: unitNames,
    })
    : '');
  const pickerDisabledReason = smallerThanBaseUnits.length > 0
    ? smallerThanBaseReason(smallerThanBaseUnits.map((unit: any) => unit.name).join('، '))
    : '';
  const pickerHintId = `pos-unit-smaller-than-base-hint-${index}`;
  const isComboLine = /::combo-[^:]+$/.test(String(item.lineKey || ''));
  const canChangeUnit = typeof onLineUnitChange === 'function'
    && saleUnits.length > 1
    && !isWeightedLine
    && !isComboLine
    && !item.trackSerials
    && !(item.serials && item.serials.length > 0)
    && Number(item.lineDiscount || 0) <= 0;
  const stockLimitNum = Number(item.stockLimit);
  const hasFiniteStockCap = !allowNegativeStockSales
    && !isServiceOrBom
    && Number.isFinite(stockLimitNum)
    && stockLimitNum > 0
    && stockLimitNum < 1e12;
  const effectiveLineStockCap = hasFiniteStockCap && Number(otherLinesQtyInUnit || 0) > 0
    ? Math.max(0, stockLimitNum - Number(otherLinesQtyInUnit || 0))
    : stockLimitNum;
  const isAtMaxStock = hasFiniteStockCap && Number(item.qty || 0) >= effectiveLineStockCap - (isWeightedLine ? 0.0001 : 0);
  const inputStep = isWeightedLine ? 0.001 : 1;
  const displayedQtyValue = draftQty !== null ? draftQty : String(item.qty ?? minQty);
  const qtyLength = displayedQtyValue.length;
  const dynamicInputWidth = `${Math.max(isWeightedLine ? 58 : 30, qtyLength * 11 + 16)}px`;
  const lockedWeightText = Number(item.qty || 0).toFixed(3);

  const handleQtyInputChange = (raw: string) => {
    setDraftQty(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (isWeightedLine && (trimmed.endsWith('.') || trimmed === '0')) return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < minQty) return;
    const normalized = isWeightedLine ? Number(parsed.toFixed(3)) : Math.round(parsed);
    if (normalized >= minQty) {
      onQtyChange(item.lineKey, normalized);
    }
  };

  const commitDraftQty = () => {
    if (draftQty === null) return;
    const trimmed = draftQty.trim();
    setDraftQty(null);
    if (!trimmed) return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < minQty) return;
    const normalized = isWeightedLine ? Number(parsed.toFixed(3)) : Math.round(parsed);
    if (normalized >= minQty && normalized !== Number(item.qty || 0)) {
      onQtyChange(item.lineKey, normalized);
    }
  };
  const itemImage = item.imageUrl || product?.imageUrl || product?.metadata?.imageUrl;
  const rawIcon = item.icon || product?.icon || 'box-package';
  const thumbSize = isMobile ? '44px' : '52px';

  return (
    <div
      ref={(el) => registerRowRef?.(item.lineKey, el)}
      className={`list-row stacked-row pos-cart-row pos-cart-row-upgraded pos-cart-grid-row ${index % 2 === 0 ? 'pos-cart-row-odd' : 'pos-cart-row-even'} ${isSelected ? 'pos-cart-row-selected' : ''} ${isRecent ? 'pos-cart-row-highlight' : ''}`.trim()}
      key={item.lineKey}
      onClick={() => onSelectLine(item.lineKey)}
      style={{ transition: 'none', animation: 'none' }}
    >
      <div className="pos-cart-col pos-cart-col-index" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
        <span className="pos-cart-index-badge">{index + 1}</span>
      </div>

      <div className="pos-cart-col pos-cart-col-thumb">
        {itemImage ? (
          <div
            className="pos-cart-product-thumb"
            style={{
              width: thumbSize,
              height: thumbSize,
              borderRadius: '10px',
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
              flexShrink: 0,
            }}
          >
            <img
              src={itemImage}
              alt={item.name}
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
              loading="lazy"
            />
          </div>
        ) : (
          <div
            className="pos-cart-product-thumb pos-cart-product-thumb-placeholder"
            style={{
              width: thumbSize,
              height: thumbSize,
              borderRadius: '10px',
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              color: '#94a3b8',
            }}
          >
            <ProductIcon name={rawIcon} size={22} />
          </div>
        )}
      </div>
      <div
        className="pos-cart-col pos-cart-col-product"
        onDoubleClick={(e) => {
          e.stopPropagation();
          onEditProduct?.(item.productId);
        }}
        style={{ cursor: 'pointer' }}
        title={itemCode ? `${item.name} - #${itemCode} (${t('pos.double_click_edit', 'انقر مرتين للتعديل')})` : `${item.name} (${t('pos.double_click_edit', 'انقر مرتين للتعديل')})`}
      >
        <div className="pos-cart-product-inline" style={{ minWidth: 0, overflow: 'hidden', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <strong
            className="pos-cart-product-name"
            style={{
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              minWidth: 0,
              display: 'inline-block',
              maxWidth: '100%',
            }}
          >
            {item.name}
          </strong>
          {itemCode ? <span className="pos-cart-product-code">#{itemCode}</span> : null}
          {allowItemModifiers && onItemModifiersClick && (
            <button
              type="button"
              className="pos-cart-modifiers-btn"
              style={{
                fontSize: '11px',
                fontWeight: 700,
                color: '#1e40af',
                background: '#eff6ff',
                border: '1px solid #bfdbfe',
                borderRadius: '6px',
                padding: '1px 6px',
                cursor: 'pointer',
                lineHeight: 1.25,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '2px',
                flexShrink: 0,
                opacity: isSelected ? 1 : 0.88,
              }}
              onClick={(e) => {
                e.stopPropagation();
                onItemModifiersClick(item.lineKey);
              }}
            >
              + {t('pos.modifiers', 'إضافات')}
            </button>
          )}
          {allowItemModifiers && item.seatNumber ? (
            <button
              type="button"
              style={{
                fontSize: '10.5px',
                fontWeight: 700,
                color: '#1e40af',
                background: '#dbeafe',
                border: '1px solid #93c5fd',
                borderRadius: '6px',
                padding: '1px 6px',
                cursor: 'pointer',
                lineHeight: 1.25,
                flexShrink: 0,
              }}
              title={__t('pos.pos_cart_panel.pos_cart_items_list.s0', 'انقر لتغيير مقعد الضيف على الطاولة')}
              onClick={(e) => {
                e.stopPropagation();
                const nextSeat = ((item.seatNumber || 1) % 6) + 1;
                onItemSeatChange?.(item.lineKey, nextSeat);
              }}
            >
              {t('pos.seat', 'مقعد')} {item.seatNumber}
            </button>
          ) : null}
          {allowItemNotes && (
            <button
              type="button"
              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px', display: 'inline-flex', alignItems: 'center', color: item.notes ? (isRestaurant ? '#dc2626' : '#170e5e') : '#94a3b8', flexShrink: 0 }}
              title={item.notes ? (isRestaurant ? t('pos.edit_kitchen_note', 'تعديل ملاحظة المطبخ') : t('pos.edit_item_note', 'تعديل ملاحظة الصنف')) : (isRestaurant ? t('pos.add_kitchen_note', 'إضافة ملاحظة وتجهيز للمطبخ') : t('pos.add_item_note', 'إضافة ملاحظة على الصنف'))}
              onClick={(e) => {
                e.stopPropagation();
                onOpenItemNotes?.(item);
              }}
            >
              <FileTextIcon size={14} color={item.notes ? (isRestaurant ? '#dc2626' : '#170e5e') : '#94a3b8'} />
            </button>
          )}
        </div>
        {item.nameEn && item.nameEn !== item.name && (
          <div dir="ltr" style={{ fontSize: '11px', color: '#64748b', fontWeight: 600, textAlign: 'right', marginTop: '1px', lineHeight: 1.2, fontFamily: 'system-ui, sans-serif', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {item.nameEn}
          </div>
        )}
        {item.notes && allowItemNotes && (
          <div
            style={{
              fontSize: '0.75rem',
              color: isRestaurant ? '#dc2626' : '#170e5e',
              background: isRestaurant ? '#fef2f2' : '#f1f5f9',
              border: isRestaurant ? '1px solid #fecaca' : '1px solid #cbd5e1',
              padding: '1px 6px',
              borderRadius: '4px',
              marginTop: '2px',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '3px',
              fontWeight: 600,
            }}
            onClick={(e) => {
              e.stopPropagation();
              onOpenItemNotes?.(item);
            }}
            title={t('pos.click_to_edit_note', 'انقر لتعديل الملاحظة')}
          >
            <span>{item.notes}</span>
          </div>
        )}
        {item.modifiers && item.modifiers.length > 0 && (
          <div
            className="pos-cart-modifiers-pills"
            style={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '4px',
              marginTop: '3px',
            }}
          >
            {item.modifiers.map((mod: any, i: number) => (
              <span
                key={i}
                className="pos-cart-modifier-pill"
                style={{
                  fontSize: '10.5px',
                  fontWeight: 700,
                  color: '#1d4ed8',
                  background: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  borderRadius: '5px',
                  padding: '1px 6px',
                  lineHeight: 1.25,
                  display: 'inline-flex',
                  alignItems: 'center',
                  whiteSpace: 'nowrap',
                }}
              >
                + {mod.name}{mod.qty > 1 ? ` (x${mod.qty})` : ''}
              </span>
            ))}
          </div>
        )}
        {item.offerName && (
          <div style={{ fontSize: '0.74rem', color: '#047857', background: '#ecfdf5', padding: '2px 6px', borderRadius: '4px', border: '1px solid #a7f3d0', marginTop: '2px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            <TagIcon size={12} color="#059669" /> {item.offerName}
            {item.offerDiscount && item.offerDiscount > 0 ? (
              <span style={{ color: '#065f46', fontWeight: 700 }}> ({t('pos.saved', 'وفرت')} {formatCurrency(item.offerDiscount * item.qty)})</span>
            ) : null}
          </div>
        )}
        {item.trackSerials ? (
          <PosLineSerialEntry
            item={item}
            onAddSerial={(lineKey, serial) => onAddLineSerial?.(lineKey, serial)}
            onRemoveSerial={(lineKey, serial) => onRemoveLineSerial?.(lineKey, serial)}
            onFocusBarcodeEntry={onFocusBarcodeEntry}
          />
        ) : item.serials && item.serials.length > 0 ? (
          <div style={{ fontSize: '0.72rem', color: '#7e22ce', background: '#faf5ff', padding: '2px 6px', borderRadius: '4px', border: '1px solid #e9d5ff', marginTop: '3px', direction: 'ltr', textAlign: 'right', display: 'flex', alignItems: 'center', gap: '4px', justifyContent: 'flex-end' }}>
            <strong>{item.serials.join(', ')}</strong> :IMEI <SmartphoneIcon size={12} color="#7e22ce" />
          </div>
        ) : null}
      </div>

      <div className="pos-cart-col pos-cart-col-qty" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '2px' }}>
        {isWeightedQtyLocked ? (
          <div
            className="pos-cart-qty-locked-badge"
            title={t('pos.scale_weight_locked_hint', 'وزن مقفول من استيكر الميزان — لتغيير الوزن احذف السطر وأعد مسح الاستيكر الجديد')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '5px',
              height: '26px',
              minHeight: '26px',
              padding: '0 9px',
              borderRadius: '6px',
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              color: '#0f172a',
              fontSize: '0.86rem',
              fontWeight: 800,
              fontVariantNumeric: 'tabular-nums',
              whiteSpace: 'nowrap',
              userSelect: 'none',
              boxSizing: 'border-box',
            }}
          >
            <LockIcon size={11} color="#64748b" />
            <input
              type="text"
              readOnly
              tabIndex={-1}
              aria-label={__t('pos.pos_cart_panel.pos_cart_items_list.s1', __t('pos.pos_cart_panel.pos_cart_items_list.s1', "الكمية"))}
              dir="ltr"
              value={lockedWeightText}
              style={{
                width: `${Math.max(38, lockedWeightText.length * 8 + 4)}px`,
                border: 'none',
                outline: 'none',
                background: 'transparent',
                padding: 0,
                margin: 0,
                color: '#0f172a',
                fontSize: '0.86rem',
                fontWeight: 800,
                fontVariantNumeric: 'tabular-nums',
                textAlign: 'center',
                pointerEvents: 'none',
              }}
            />
            {item.unitName ? (
              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b' }}>
                {item.unitName}
              </span>
            ) : null}
          </div>
        ) : isWeightedLine ? (
          <div className="pos-cart-qty-shell pos-cart-qty-shell-weighted" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '4px', width: 'auto' }}>
            <input
              type="number"
              className="no-spin-arrows"
              inputMode="decimal"
              aria-label={__t('pos.pos_cart_panel.pos_cart_items_list.s1', __t('pos.pos_cart_panel.pos_cart_items_list.s1', "الكمية"))}
              dir="ltr"
              style={{
                fontVariantNumeric: 'tabular-nums',
                textAlign: 'center',
                width: dynamicInputWidth,
                minWidth: '58px',
                maxWidth: '90px',
                height: '26px',
                minHeight: '26px',
                fontSize: '0.9rem',
                fontWeight: 700,
                padding: '0 6px',
                boxSizing: 'border-box',
                borderRadius: '6px',
              }}
              min={minQty}
              step={inputStep}
              max={item.stockLimit}
              value={displayedQtyValue}
              onWheel={(event) => (event.currentTarget as HTMLInputElement).blur()}
              onFocus={(event) => {
                onSelectLine(item.lineKey);
                setDraftQty(String(item.qty ?? minQty));
                event.currentTarget.select();
              }}
              onBlur={commitDraftQty}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                if (
                  event.key === 'ArrowUp' ||
                  event.key === 'ArrowDown' ||
                  event.key === '+' ||
                  event.key === '-' ||
                  event.key === '=' ||
                  event.code === 'NumpadAdd' ||
                  event.code === 'NumpadSubtract'
                ) {
                  event.preventDefault();
                  return;
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitDraftQty();
                  (event.currentTarget as HTMLInputElement).blur();
                  onFocusBarcodeEntry?.();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setDraftQty(null);
                  (event.currentTarget as HTMLInputElement).blur();
                  onFocusBarcodeEntry?.();
                }
              }}
              onChange={(event) => handleQtyInputChange(event.target.value)}
            />
            {item.unitName ? (
              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', whiteSpace: 'nowrap' }}>
                {item.unitName}
              </span>
            ) : null}
          </div>
        ) : (
        <div className="pos-cart-qty-shell" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '3px', width: 'auto' }}>
          <button
            type="button"
            className="pos-cart-qty-btn"
            disabled={isAtMaxStock}
            style={{
              height: '26px',
              minHeight: '26px',
              width: '26px',
              minWidth: '26px',
              fontSize: '1.05rem',
              padding: 0,
              opacity: isAtMaxStock ? 0.4 : 1,
              cursor: isAtMaxStock ? 'not-allowed' : 'pointer',
            }}
            aria-label={`زيادة كمية ${item.name}`}
            title={isAtMaxStock ? t('pos.max_stock_reached_hint', `وصلت للحد المتاح بالمخزون (${stockLimitNum})`) : undefined}
            onFocus={() => onSelectLine(item.lineKey)}
            onClick={(event) => {
              event.stopPropagation();
              if (isAtMaxStock) {
                onFocusBarcodeEntry?.();
                return;
              }
              if (onChangeLineQtyByDelta) {
                onChangeLineQtyByDelta(item.lineKey, 1);
              } else {
                onQtyChange(item.lineKey, Math.min(Number(item.stockLimit || item.qty + 1), Number(item.qty || minQty) + 1));
              }
            }}
          >
            +
          </button>
          <input
            type="number"
            className="no-spin-arrows"
            inputMode="decimal"
            aria-label={__t('pos.pos_cart_panel.pos_cart_items_list.s1', __t('pos.pos_cart_panel.pos_cart_items_list.s1', "الكمية"))}
            dir="ltr"
            style={{
              fontVariantNumeric: 'tabular-nums',
              textAlign: 'center',
              width: dynamicInputWidth,
              minWidth: '30px',
              maxWidth: '85px',
              height: '26px',
              minHeight: '26px',
              fontSize: '0.92rem',
              padding: '0 4px',
              boxSizing: 'border-box',
              borderRadius: '6px',
            }}
            min={minQty}
            step={inputStep}
            max={item.stockLimit}
            value={displayedQtyValue}
            onWheel={(event) => (event.currentTarget as HTMLInputElement).blur()}
            onFocus={(event) => {
              onSelectLine(item.lineKey);
              setDraftQty(String(item.qty ?? minQty));
              event.currentTarget.select();
            }}
            onBlur={commitDraftQty}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitDraftQty();
                (event.currentTarget as HTMLInputElement).blur();
                onFocusBarcodeEntry?.();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setDraftQty(null);
                (event.currentTarget as HTMLInputElement).blur();
                onFocusBarcodeEntry?.();
              }
            }}
            onChange={(event) => handleQtyInputChange(event.target.value)}
          />
          <button
            type="button"
            className="pos-cart-qty-btn"
            disabled={isAtMinQty}
            style={{
              height: '26px',
              minHeight: '26px',
              width: '26px',
              minWidth: '26px',
              fontSize: '1.05rem',
              padding: 0,
              opacity: isAtMinQty ? 0.4 : 1,
              cursor: isAtMinQty ? 'not-allowed' : 'pointer',
            }}
            aria-label={`تقليل كمية ${item.name}`}
            title={isAtMinQty ? t('pos.use_delete_to_remove', 'الحد الأدنى 1 — لحذف الصنف استخدم زر الحذف') : undefined}
            onFocus={() => onSelectLine(item.lineKey)}
            onClick={(event) => {
              event.stopPropagation();
              if (isAtMinQty) {
                onFocusBarcodeEntry?.();
                return;
              }
              if (onChangeLineQtyByDelta) {
                onChangeLineQtyByDelta(item.lineKey, -1);
              } else {
                onQtyChange(item.lineKey, Math.max(minQty, Number(item.qty || minQty) - 1));
              }
            }}
          >
            −
          </button>
        </div>
        )}
        {canChangeUnit ? (
          <>
          <select
            aria-label={t('pos.sale_unit', 'وحدة البيع')}
            aria-describedby={pickerDisabledReason ? pickerHintId : undefined}
            title={pickerDisabledReason || undefined}
            value={String(item.unitId || item.unitName || '')}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => {
              const nextUnitId = event.target.value;
              if (nextUnitId && nextUnitId !== String(item.unitId || '')) {
                onLineUnitChange(item.lineKey, nextUnitId);
              }
            }}
            style={{
              height: '22px',
              minHeight: '22px',
              maxWidth: '100%',
              fontSize: '11px',
              fontWeight: 700,
              color: '#170e5e',
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: '5px',
              padding: '0 2px',
              paddingInlineEnd: '16px',
              boxSizing: 'border-box',
              cursor: 'pointer',
              outline: 'none',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
            }}
          >
            {saleUnits.map((unit: any) => (
              <option
                key={String(unit.id || unit.name)}
                value={String(unit.id || unit.name)}
                disabled={isSmallerThanBase(unit)}
                title={isSmallerThanBase(unit) ? smallerThanBaseReason(unit.name) : undefined}
              >
                {unit.name}
              </option>
            ))}
          </select>
          {pickerDisabledReason ? (
            <span
              id={pickerHintId}
              style={{
                fontSize: '10px',
                fontWeight: 700,
                color: '#b45309',
                lineHeight: 1.35,
                textAlign: 'center',
                maxWidth: '150px',
              }}
            >
              {pickerDisabledReason}
            </span>
          ) : null}
          </>
        ) : null}
      </div>

      <div className="pos-cart-col pos-cart-col-price" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', textAlign: 'center', width: '100%' }}>
        {item.originalPrice && item.originalPrice > item.price ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center' }}>
            <span style={{ textDecoration: 'line-through', color: '#94a3b8', fontSize: '0.74rem', lineHeight: 1 }}>
              {formatCurrency(item.originalPrice)}
            </span>
            <strong className="pos-cart-number" style={{ color: '#15803d', textAlign: 'center' }}>{formatCurrency(effectiveUnitPrice)}</strong>
          </div>
        ) : (
          <strong className="pos-cart-number" style={{ textAlign: 'center' }}>{formatCurrency(effectiveUnitPrice)}</strong>
        )}
      </div>

      <div className="pos-cart-col pos-cart-col-total" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', textAlign: 'center', width: '100%' }}>
        <strong
          className="pos-cart-number pos-cart-number-total"
          dir="ltr"
          style={{
            direction: 'ltr',
            display: 'inline-block',
            textAlign: 'left',
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
          }}
        >
          {formatCurrencyWithCode(lineTotal)}
        </strong>
        {/* INV-POS-LINE-DISCOUNT: per-line TOTAL discount (amount) for
          * this line only — the clothes-shop case: one clearance piece
          * in a 4-piece sale. Shown only where the panel passes the
          * handler (the POS cart); disabled without the discount
          * permission, same lock as the header discount. The action
          * clamps the amount to the line gross at book digits. */}
        {typeof onLineDiscountChange === 'function' && (
          hasLineDiscount || isEditingDiscount ? (
            <span
              className="pos-cart-line-discount-wrap"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '2px',
                marginTop: '2px',
                fontSize: '10.5px',
                color: hasLineDiscount ? '#047857' : '#64748b',
                fontWeight: 700,
                whiteSpace: 'nowrap',
                background: hasLineDiscount ? '#ecfdf5' : '#f8fafc',
                border: `1px solid ${hasLineDiscount ? '#a7f3d0' : '#e2e8f0'}`,
                borderRadius: '4px',
                padding: '1px 3px',
                boxSizing: 'border-box',
                lineHeight: 1,
              }}
              onClick={(event) => event.stopPropagation()}
            >
              <span style={{ fontSize: '10px', color: hasLineDiscount ? '#047857' : '#64748b', fontWeight: 700, userSelect: 'none' }}>
                {t('pos.line_discount_short', 'خصم')}
              </span>
              <input inputMode="decimal"
                type="number"
                className="pos-cart-discount-input no-spin-arrows"
                aria-label={t('pos.line_discount', 'خصم الصنف')}
                value={Number(item.lineDiscount || 0) > 0 ? String(item.lineDiscount) : ''}
                placeholder="0"
                min={0}
                max={calcCartLineTotal(item)}
                step="0.01"
                disabled={!canApplyDiscount}
                autoFocus={isEditingDiscount}
                onWheel={(event) => (event.currentTarget as HTMLInputElement).blur()}
                onBlur={() => {
                  if (!Number(item.lineDiscount || 0)) {
                    setIsEditingDiscount(false);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === 'Escape') {
                    e.preventDefault();
                    (e.target as HTMLInputElement).blur();
                    onFocusBarcodeEntry?.();
                  }
                }}
                onChange={(event) => {
                  const parsed = Number(event.target.value);
                  onLineDiscountChange(item.lineKey, Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
                }}
                style={{
                  width: '42px',
                  height: '18px',
                  minHeight: '18px',
                  maxHeight: '18px',
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '0 3px',
                  border: `1px solid ${hasLineDiscount ? '#6ee7b7' : '#cbd5e1'}`,
                  borderRadius: '3px',
                  textAlign: 'center',
                  direction: 'ltr',
                  background: '#ffffff',
                  color: hasLineDiscount ? '#047857' : '#0f172a',
                  boxSizing: 'border-box',
                  outline: 'none',
                }}
              />
              {hasLineDiscount && (
                <button
                  type="button"
                  className="pos-cart-clear-discount-btn"
                  title={t('common.remove', 'إلغاء الخصم')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onLineDiscountChange(item.lineKey, 0);
                    setIsEditingDiscount(false);
                    onFocusBarcodeEntry?.();
                  }}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    cursor: 'pointer',
                    padding: '0 2px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#059669',
                    fontSize: '12px',
                    fontWeight: 700,
                    lineHeight: 1,
                  }}
                >
                  ×
                </button>
              )}
            </span>
          ) : (
            <button
              type="button"
              className="pos-cart-add-discount-btn"
              disabled={!canApplyDiscount}
              onClick={(event) => {
                event.stopPropagation();
                setIsEditingDiscount(true);
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '2px',
                marginTop: '2px',
                fontSize: '10.5px',
                fontWeight: 600,
                color: '#94a3b8',
                background: 'transparent',
                border: 'none',
                cursor: canApplyDiscount ? 'pointer' : 'default',
                padding: '1px 4px',
                borderRadius: '4px',
                lineHeight: 1,
                whiteSpace: 'nowrap',
              }}
              title={t('pos.line_discount', 'إضافة خصم على الصنف')}
            >
              + {t('pos.line_discount_short', 'خصم')}
            </button>
          )
        )}
        {showUnitPriceHint && item.qty > 1 && (
          <span
            className="pos-cart-unit-price-mobile-hint"
            dir="ltr"
            style={{
              fontSize: '10.5px',
              color: '#64748b',
              fontWeight: 600,
              direction: 'ltr',
              display: 'inline-block',
              marginTop: '1px',
              whiteSpace: 'nowrap',
            }}
          >
            ({formatCurrencyWithCode(effectiveUnitPrice)} / للوحدة)
          </span>
        )}
      </div>

      <div className="pos-cart-col pos-cart-col-remove" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', width: '100%' }}>
        <button
          type="button"
          className="pos-cart-remove-button"
          style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', height: '26px', minHeight: '26px', width: '26px', minWidth: '26px', padding: 0, borderRadius: '6px' }}
          onFocus={() => onSelectLine(item.lineKey)}
          onClick={(event) => {
            event.stopPropagation();
            onRemoveItem(item.lineKey);
          }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h18"></path>
            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path>
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>
          </svg>
        </button>
      </div>
    </div>
  );
});

