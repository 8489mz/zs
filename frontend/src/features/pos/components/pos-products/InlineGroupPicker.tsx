// Group option picker — the chooser shown when a product group is opened
// from the panel. Pure move; the panel keeps all state and mounts this
// component with the open group and its callbacks.

import { useEffect, useMemo, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CheckIcon, LayersIcon, PlusIcon, XIcon } from '@/shared/components/icons/AppIcons';
import { formatCurrencyWithCode } from '@/lib/format';
import { type PosProductGroup } from '@/features/pos/lib/pos-product-groups';
import type { Product } from '@/types/domain';
import type { PosPriceType } from '@/features/pos/types/pos.types';
import { ProductIcon } from '@/shared/components/icons/product-svg-catalog';
import { useIsMobile } from '@/shared/hooks/use-is-mobile';
import { toast } from '@/shared/components/system-alert';

const arCollator = new Intl.Collator('ar', { numeric: true, sensitivity: 'base' });

function normalizeArabicColorKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ');
}

const VARIANT_COLOR_MAP: Record<string, string> = {
  'ابيض': '#ffffff',
  'white': '#ffffff',
  'اوف وايت': '#f5f0e6',
  'كريمي': '#f5f0e6',
  'اسود': '#0f172a',
  'black': '#0f172a',
  'كحلي': '#1e3a8a',
  'navy': '#1e3a8a',
  'احمر': '#dc2626',
  'red': '#dc2626',
  'ازرق': '#2563eb',
  'blue': '#2563eb',
  'جينز': '#3b6998',
  'بيبي بلو': '#93c5fd',
  'اخضر': '#16a34a',
  'green': '#16a34a',
  'منت': '#6ee7b7',
  'مينت': '#6ee7b7',
  'رمادي': '#64748b',
  'رصاصي': '#64748b',
  'gray': '#64748b',
  'grey': '#64748b',
  'فحمي': '#334155',
  'بيج': '#d4b996',
  'beige': '#d4b996',
  'كافيه': '#a67c52',
  'كاميل': '#c19a6b',
  'بني': '#78350f',
  'brown': '#78350f',
  'شوكولاته': '#4e2a1e',
  'اصفر': '#eab308',
  'yellow': '#eab308',
  'مسطرده': '#d97706',
  'وردي': '#ec4899',
  'بينك': '#ec4899',
  'بمبي': '#f472b6',
  'كشمير': '#d88c9a',
  'pink': '#ec4899',
  'فوشيا': '#d946ef',
  'برتقالي': '#ea580c',
  'orange': '#ea580c',
  'زيتي': '#556b2f',
  'زيتوني': '#556b2f',
  'olive': '#556b2f',
  'نبيتي': '#800020',
  'عنابي': '#701a75',
  'برجندي': '#800020',
  'burgundy': '#800020',
  'سماوي': '#0ea5e9',
  'لبني': '#38bdf8',
  'موف': '#8b5cf6',
  'بنفسجي': '#8b5cf6',
  'purple': '#8b5cf6',
  'فضي': '#cbd5e1',
  'silver': '#cbd5e1',
  'ذهبي': '#eab308',
  'gold': '#eab308',
  'خردلي': '#d97706',
  'هافان': '#c2410c',
  'ليموني': '#a3e635',
  'تركواز': '#06b6d4',
  'تيفاني': '#14b8a6',
  'بترولي': '#0f4c5c',
};

function getArabicColorHex(colorName?: string): string | null {
  if (!colorName) return null;
  const key = normalizeArabicColorKey(colorName);
  return VARIANT_COLOR_MAP[key] || null;
}

const APPAREL_SIZE_RANK: Record<string, number> = {
  '3xs': 1,
  'xxxs': 1,
  '2xs': 2,
  'xxs': 2,
  'xs': 3,
  's': 4,
  'small': 4,
  'صغير': 4,
  'm': 5,
  'medium': 5,
  'وسط': 5,
  'متوسط': 5,
  'l': 6,
  'large': 6,
  'كبير': 6,
  'xl': 7,
  'xlarge': 7,
  '2xl': 8,
  'xxl': 8,
  '3xl': 9,
  'xxxl': 9,
  '4xl': 10,
  'xxxxl': 10,
  '5xl': 11,
  '6xl': 12,
  '7xl': 13,
  'free': 90,
  'onesize': 90,
  'فري سايز': 90,
  'موحد': 90,
};

function getSizeSortOrder(size: string): { bucket: number; value: number; raw: string } {
  const cleaned = size.trim().toLowerCase().replace(/\s+/g, '');
  const arCleaned = size.trim().toLowerCase();
  if (cleaned in APPAREL_SIZE_RANK) {
    return { bucket: 0, value: APPAREL_SIZE_RANK[cleaned], raw: size };
  }
  if (arCleaned in APPAREL_SIZE_RANK) {
    return { bucket: 0, value: APPAREL_SIZE_RANK[arCleaned], raw: size };
  }
  const numMatch = cleaned.match(/^(\d+(?:\.\d+)?)/);
  if (numMatch) {
    return { bucket: 1, value: Number(numMatch[1]), raw: size };
  }
  return { bucket: 2, value: 0, raw: size };
}

function compareVariantSizes(a: string, b: string): number {
  const ordA = getSizeSortOrder(a);
  const ordB = getSizeSortOrder(b);
  if (ordA.bucket !== ordB.bucket) return ordA.bucket - ordB.bucket;
  if (ordA.bucket !== 2 && ordA.value !== ordB.value) return ordA.value - ordB.value;
  return arCollator.compare(a, b);
}

function resolveVariantPrice(product: Product, priceType: PosPriceType): number {
  // INV-VAN-PRICE-LIST-WIRING: the 4-tier display price
  // (same fallback order as getProductPrice on the
  // server: half-wholesale -> wholesale -> retail).
  const raw = priceType === 'wholesale' ? (product.wholesalePrice || product.retailPrice)
    : priceType === 'half_wholesale' ? (product.halfWholesalePrice || product.wholesalePrice || product.retailPrice)
    : priceType === 'credit' ? (product.creditPrice || product.retailPrice)
    : product.retailPrice;
  return Number(raw || 0);
}

function isProductOutOfStock(product: Product, allowNegativeStockSales: boolean): boolean {
  return !allowNegativeStockSales
    && product.itemType !== 'service'
    && !product.hasBom
    && (Number(product.stock) || 0) <= 0;
}

export function InlineGroupPicker({
  group,
  onClose,
  onAddProduct,
  priceType,
  searchInputRef,
  allowNegativeStockSales = false,
  isMobile: isMobileProp,
  focusSearchInput,
}: {
  group: PosProductGroup;
  onClose: () => void;
  onAddProduct: (product: Product) => void;
  priceType: PosPriceType;
  searchInputRef: RefObject<HTMLInputElement | null>;
  allowNegativeStockSales?: boolean;
  isMobile?: boolean;
  focusSearchInput: (ref: RefObject<HTMLInputElement | null>) => void;
}) {
  const { t } = useTranslation();
  const isMobileHook = useIsMobile(900);
  const isMobile = isMobileProp !== undefined ? isMobileProp : isMobileHook;
  const [selectedColor, setSelectedColor] = useState('');
  const [selectedSize, setSelectedSize] = useState('');
  const [keepOpen, setKeepOpen] = useState(false);
  const [sessionCounts, setSessionCounts] = useState<Record<string, number>>({});

  useEffect(() => {
    setSelectedColor('');
    setSelectedSize('');
    setKeepOpen(false);
    setSessionCounts({});
  }, [group.key]);

  useEffect(() => {
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        if (!isMobile) focusSearchInput(searchInputRef);
      }
    }
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose, searchInputRef, isMobile, focusSearchInput]);

  const sortedSizes = useMemo(() => {
    return [...group.sizes].sort(compareVariantSizes);
  }, [group.sizes]);

  const sortedColors = useMemo(() => {
    return [...group.colors];
  }, [group.colors]);

  const priceSummary = useMemo(() => {
    let min = Infinity;
    let max = -Infinity;
    let availableVariants = 0;
    for (let i = 0; i < group.products.length; i++) {
      const p = group.products[i];
      const price = resolveVariantPrice(p, priceType);
      if (price < min) min = price;
      if (price > max) max = price;
      if (!isProductOutOfStock(p, allowNegativeStockSales)) {
        availableVariants += 1;
      }
    }
    if (!Number.isFinite(min)) {
      min = 0;
      max = 0;
    }
    return {
      minPrice: min,
      maxPrice: max,
      isUniformPrice: Math.abs(max - min) < 0.0005,
      availableVariants,
    };
  }, [group.products, priceType, allowNegativeStockSales]);

  // Build O(N) lookup map for Color x Size matrix mode (never scan inside nested loops).
  const matrixData = useMemo(() => {
    const map = new Map<string, Product>();
    const unmapped: Product[] = [];
    let hasCollision = false;
    for (let i = 0; i < group.products.length; i++) {
      const product = group.products[i];
      const color = String(product.color || '').trim();
      const size = String(product.size || '').trim();
      if (!color || !size) {
        unmapped.push(product);
        continue;
      }
      const key = `${color}\0${size}`;
      if (map.has(key)) {
        hasCollision = true;
        unmapped.push(product);
      } else {
        map.set(key, product);
      }
    }
    return { map, unmapped, hasCollision };
  }, [group.products]);

  const isMatrixMode = !isMobile
    && !matrixData.hasCollision
    && sortedColors.length >= 2
    && sortedSizes.length >= 2;

  const visibleMatrixColors = useMemo(() => {
    if (!selectedColor) return sortedColors;
    return sortedColors.filter((c) => c === selectedColor);
  }, [sortedColors, selectedColor]);

  const filteredProducts = useMemo(() => {
    const matches = group.products.filter((product) => {
      if (selectedColor && String(product.color || '').trim() !== selectedColor) return false;
      if (selectedSize && String(product.size || '').trim() !== selectedSize) return false;
      return true;
    });
    return [...matches].sort((a, b) => {
      const aColor = String(a.color || '').trim();
      const bColor = String(b.color || '').trim();
      if (aColor !== bColor) return arCollator.compare(aColor, bColor);
      return compareVariantSizes(String(a.size || '').trim(), String(b.size || '').trim());
    });
  }, [selectedColor, selectedSize, group.products]);

  const showMatrixColorFilter = isMatrixMode && sortedColors.length > 7;
  const showColorFilter = !isMatrixMode && ((sortedColors.length > 1 && sortedSizes.length > 0) || sortedColors.length > 6);
  const showSizeFilter = !isMatrixMode && ((sortedSizes.length > 1 && sortedColors.length > 0) || sortedSizes.length > 6);

  const totalSessionAdded = useMemo(() => {
    let total = 0;
    const values = Object.values(sessionCounts);
    for (let i = 0; i < values.length; i++) total += values[i];
    return total;
  }, [sessionCounts]);

  const handleClose = () => {
    onClose();
    if (!isMobile) focusSearchInput(searchInputRef);
  };

  const handlePickVariant = (product: Product) => {
    const outOfStock = isProductOutOfStock(product, allowNegativeStockSales);
    if (outOfStock) {
      toast.warning(t('pos.variant_out_of_stock_warning', 'هذا الاختيار نافذ من المخزون ولا يمكن بيعه حالياً'));
      return;
    }
    if (typeof window !== 'undefined' && 'vibrate' in navigator) {
      try { navigator.vibrate(15); } catch { /* ignore */ }
    }
    onAddProduct(product);
    if (keepOpen) {
      const key = String(product.id);
      setSessionCounts((prev) => ({ ...prev, [key]: (prev[key] || 0) + 1 }));
    } else {
      handleClose();
    }
  };

  const renderStockText = (product: Product, outOfStock: boolean) => {
    if (outOfStock) return t('pos.out_of_stock_short', 'نفد');
    if (product.itemType === 'service' || product.hasBom) {
      return t('pos.available_generic', 'متاح');
    }
    const stockNum = Number(product.stock) || 0;
    return `${t('pos.available_stock', 'متوفر')} ${stockNum}`;
  };

  const getStockColor = (product: Product, outOfStock: boolean) => {
    if (outOfStock) return '#94a3b8';
    if (product.itemType === 'service' || product.hasBom) return '#15803d';
    const stockNum = Number(product.stock) || 0;
    if (stockNum <= 0) return '#64748b';
    if (stockNum <= 2) return '#b45309';
    return '#15803d';
  };

  const pickerContent = (
    <div className={`pos-inline-picker-overlay ${isMobile ? 'is-mobile' : 'is-desktop'}`} role="presentation">
      <button
        type="button"
        className="pos-inline-picker-backdrop"
        aria-label={t('pos.pos_inline_picker.close_picker', 'إغلاق الاختيارات')}
        onClick={handleClose}
      />
      <section
        className={`pos-inline-picker-panel ${isMatrixMode ? 'is-matrix' : 'is-grid'}`}
        aria-label={`اختيارات ${group.title}`}
        dir="rtl"
      >
        {/* Mobile top drag handle */}
        {isMobile && (
          <div
            className="pos-sheet-drag-handle"
            style={{
              width: '36px',
              height: '4px',
              borderRadius: '2px',
              backgroundColor: '#cbd5e1',
              margin: '0 auto 4px auto',
              flexShrink: 0,
            }}
          />
        )}

        {/* Header */}
        <div className="pos-inline-picker-head">
          <div className="pos-inline-picker-head-info">
            <span
              style={{
                width: '3.5px',
                height: '18px',
                backgroundColor: '#170e5e',
                borderRadius: '2px',
                display: 'inline-block',
                flexShrink: 0,
              }}
            />
            {group.imageUrl ? (
              <img
                src={group.imageUrl}
                alt={group.title}
                style={{
                  width: '30px',
                  height: '30px',
                  borderRadius: '7px',
                  objectFit: 'contain',
                  border: '1px solid #e2e8f0',
                  flexShrink: 0,
                  background: '#ffffff',
                }}
              />
            ) : group.products[0]?.icon ? (
              <div
                style={{
                  width: '30px',
                  height: '30px',
                  borderRadius: '7px',
                  background: '#eef2ff',
                  color: '#170e5e',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  border: '1px solid #c7d2fe',
                }}
              >
                <ProductIcon name={group.products[0].icon} size={16} />
              </div>
            ) : null}

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
              <h4 title={group.title}>{group.title}</h4>
              <span className="pos-inline-picker-price-pill">
                {priceSummary.isUniformPrice
                  ? formatCurrencyWithCode(priceSummary.minPrice)
                  : `${formatCurrencyWithCode(priceSummary.minPrice)} – ${formatCurrencyWithCode(priceSummary.maxPrice)}`}
              </span>
              <span className="pos-inline-picker-count-pill">
                {isMatrixMode ? group.products.length : filteredProducts.length} {t('pos.pos_inline_picker.options_count', 'خيار')}
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            <button
              type="button"
              className={`pos-inline-picker-pin-btn ${keepOpen ? 'is-active' : ''}`}
              onClick={() => setKeepOpen((prev) => !prev)}
              title={t('pos.pos_inline_picker.multi_add_hint', 'تثبيت النافذة لإضافة أكثر من لون أو مقاس متتالي')}
              aria-pressed={keepOpen}
            >
              <LayersIcon size={13} strokeWidth={2.2} />
              <span>{t('pos.pos_inline_picker.multi_add', 'إضافة متعددة')}</span>
            </button>

            <button
              type="button"
              className="pos-inline-picker-close-btn"
              aria-label={t('pos.pos_inline_picker.close', 'إغلاق')}
              onClick={handleClose}
            >
              <XIcon size={14} strokeWidth={2.4} color="currentColor" style={{ display: 'block', margin: 'auto' }} />
            </button>
          </div>
        </div>

        {/* Optional Color Filter Chips (Matrix when >7 colors, or Grid/Mobile multi-option) */}
        {showMatrixColorFilter || showColorFilter ? (
          <div className="pos-inline-picker-filter-block">
            <span>{t('pos.pos_inline_picker.color', 'اللون')}:</span>
            <div className="pos-chip-row">
              <button
                type="button"
                className={`pos-option-chip ${!selectedColor ? 'is-active' : ''}`}
                onClick={() => setSelectedColor('')}
              >
                {t('common.all', 'الكل')}
              </button>
              {sortedColors.map((color) => {
                const isActive = selectedColor === color;
                const hex = getArabicColorHex(color);
                return (
                  <button
                    key={color}
                    type="button"
                    className={`pos-option-chip ${isActive ? 'is-active' : ''}`}
                    onClick={() => {
                      const nextColor = isActive ? '' : color;
                      setSelectedColor(nextColor);
                      if (!isMatrixMode && nextColor && selectedSize) {
                        const hasCombo = group.products.some(
                          (p) => String(p.color || '').trim() === nextColor && String(p.size || '').trim() === selectedSize,
                        );
                        if (!hasCombo) {
                          const availableSize = group.products.find((p) => String(p.color || '').trim() === nextColor)?.size || '';
                          setSelectedSize(String(availableSize).trim());
                        }
                      }
                    }}
                  >
                    {hex ? (
                      <span
                        className="pos-option-chip-swatch"
                        style={{
                          backgroundColor: hex,
                          border: hex === '#ffffff' || hex === '#f5f0e6'
                            ? '1px solid #94a3b8'
                            : isActive
                              ? '1px solid rgba(255,255,255,0.65)'
                              : '1px solid rgba(15,23,42,0.2)',
                        }}
                      />
                    ) : null}
                    <span>{color}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Size Filter Chips (Grid/Mobile only — Matrix already displays sizes as columns) */}
        {showSizeFilter ? (
          <div className="pos-inline-picker-filter-block">
            <span>{sortedColors.length ? t('pos.pos_inline_picker.size_unit', 'المقاس') : t('pos.pos_inline_picker.option', 'الاختيار')}:</span>
            <div className="pos-chip-row">
              <button
                type="button"
                className={`pos-option-chip ${!selectedSize ? 'is-active' : ''}`}
                onClick={() => setSelectedSize('')}
              >
                {t('common.all', 'الكل')}
              </button>
              {sortedSizes.map((size) => {
                const isActive = selectedSize === size;
                return (
                  <button
                    key={size}
                    type="button"
                    className={`pos-option-chip ${isActive ? 'is-active' : ''}`}
                    onClick={() => {
                      const nextSize = isActive ? '' : size;
                      setSelectedSize(nextSize);
                      if (nextSize && selectedColor) {
                        const hasCombo = group.products.some(
                          (p) => String(p.color || '').trim() === selectedColor && String(p.size || '').trim() === nextSize,
                        );
                        if (!hasCombo) {
                          const availableColor = group.products.find((p) => String(p.size || '').trim() === nextSize)?.color || '';
                          setSelectedColor(String(availableColor).trim());
                        }
                      }
                    }}
                  >
                    {size}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Body: 2D Matrix on Desktop for Color x Size, or Clean Card Grid */}
        <div className="pos-inline-picker-body thin-scrollbar">
          {isMatrixMode ? (
            <div className="pos-variant-matrix-wrap">
              <table className="pos-variant-matrix-table">
                <thead>
                  <tr>
                    <th className="pos-variant-matrix-corner">
                      {t('pos.pos_inline_picker.color_size_header', 'اللون / المقاس')}
                    </th>
                    {sortedSizes.map((size) => (
                      <th key={size} className="pos-variant-matrix-size-th">
                        {size}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visibleMatrixColors.map((color) => {
                    const hex = getArabicColorHex(color);
                    return (
                      <tr key={color} className="pos-variant-matrix-tr">
                        <td className="pos-variant-matrix-color-td">
                          <div className="pos-variant-matrix-color-label" title={color}>
                            {hex ? (
                              <span
                                className="pos-variant-color-dot"
                                style={{
                                  backgroundColor: hex,
                                  border: hex === '#ffffff' || hex === '#f5f0e6'
                                    ? '1.5px solid #94a3b8'
                                    : '1px solid rgba(15, 23, 42, 0.2)',
                                }}
                              />
                            ) : null}
                            <span className="pos-variant-matrix-color-name">{color}</span>
                          </div>
                        </td>
                        {sortedSizes.map((size) => {
                          const product = matrixData.map.get(`${color}\0${size}`);
                          if (!product) {
                            return (
                              <td key={size} className="pos-variant-matrix-td">
                                <div className="pos-variant-matrix-empty" aria-hidden="true">—</div>
                              </td>
                            );
                          }
                          const outOfStock = isProductOutOfStock(product, allowNegativeStockSales);
                          const price = resolveVariantPrice(product, priceType);
                          const addedQty = sessionCounts[String(product.id)] || 0;
                          const stockLabel = renderStockText(product, outOfStock);
                          const stockColor = getStockColor(product, outOfStock);
                          const showCellPrice = !priceSummary.isUniformPrice;

                          return (
                            <td key={size} className="pos-variant-matrix-td">
                              <button
                                type="button"
                                className={`pos-variant-matrix-cell ${outOfStock ? 'is-out-of-stock' : ''} ${addedQty > 0 ? 'is-added' : ''}`.trim()}
                                title={`${color} / ${size} — ${formatCurrencyWithCode(price)} — ${stockLabel}`}
                                onClick={() => handlePickVariant(product)}
                              >
                                {addedQty > 0 ? (
                                  <span className="pos-variant-added-badge">+{addedQty}</span>
                                ) : null}
                                {showCellPrice ? (
                                  <span className="pos-variant-matrix-price">
                                    {formatCurrencyWithCode(price)}
                                  </span>
                                ) : null}
                                <span
                                  className="pos-variant-matrix-stock"
                                  style={{ color: stockColor }}
                                >
                                  {stockLabel}
                                </span>
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              {/* Unmapped standalone variants (if any lack color or size in mixed groups) */}
              {matrixData.unmapped.length > 0 ? (
                <div className="pos-variant-card-grid" style={{ marginTop: '10px' }}>
                  {matrixData.unmapped.map((product) => {
                    const price = resolveVariantPrice(product, priceType);
                    const outOfStock = isProductOutOfStock(product, allowNegativeStockSales);
                    const variantLabel = [product.color, product.size].filter(Boolean).join(' / ') || product.name;
                    const colorHex = getArabicColorHex(product.color);
                    const addedQty = sessionCounts[String(product.id)] || 0;
                    const stockLabel = renderStockText(product, outOfStock);
                    const stockColor = getStockColor(product, outOfStock);
                    return (
                      <button
                        key={product.id}
                        type="button"
                        className={`pos-variant-card ${outOfStock ? 'is-out-of-stock' : ''} ${addedQty > 0 ? 'is-added' : ''}`.trim()}
                        onClick={() => handlePickVariant(product)}
                      >
                        <div className="pos-variant-card-top">
                          <div className="pos-variant-card-title-wrap">
                            {colorHex ? (
                              <span
                                className="pos-variant-color-dot"
                                style={{
                                  backgroundColor: colorHex,
                                  border: colorHex === '#ffffff' || colorHex === '#f5f0e6'
                                    ? '1.5px solid #94a3b8'
                                    : '1px solid rgba(15, 23, 42, 0.2)',
                                }}
                              />
                            ) : null}
                            <strong className="pos-variant-card-title" title={variantLabel}>{variantLabel}</strong>
                          </div>
                          {addedQty > 0 ? (
                            <span className="pos-variant-added-pill">+{addedQty}</span>
                          ) : !outOfStock ? (
                            <span className="pos-variant-card-plus" aria-hidden="true">
                              <PlusIcon size={12} strokeWidth={2.5} />
                            </span>
                          ) : null}
                        </div>
                        <div className="pos-variant-card-bottom">
                          <span className="pos-variant-card-stock" style={{ color: stockColor }}>{stockLabel}</span>
                          {!priceSummary.isUniformPrice ? (
                            <span className="pos-variant-card-price">{formatCurrencyWithCode(price)}</span>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : filteredProducts.length === 0 ? (
            <div
              style={{
                padding: '24px 12px',
                textAlign: 'center',
                color: '#64748b',
                fontSize: '12.5px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
              }}
            >
              <span>{t('pos.pos_inline_picker.no_matches', 'لا توجد خيارات مطابقة لهذا التحديد')}</span>
              <button
                type="button"
                className="pos-option-chip is-active"
                onClick={() => { setSelectedColor(''); setSelectedSize(''); }}
              >
                {t('pos.pos_inline_picker.reset_filters', 'عرض كافة الخيارات')}
              </button>
            </div>
          ) : (
            <div className="pos-variant-card-grid">
              {filteredProducts.map((product) => {
                const price = resolveVariantPrice(product, priceType);
                const outOfStock = isProductOutOfStock(product, allowNegativeStockSales);
                const variantLabel = [product.color, product.size].filter(Boolean).join(' / ') || product.name;
                const colorHex = getArabicColorHex(product.color);
                const addedQty = sessionCounts[String(product.id)] || 0;
                const stockLabel = renderStockText(product, outOfStock);
                const stockColor = getStockColor(product, outOfStock);

                return (
                  <button
                    key={product.id}
                    type="button"
                    className={`pos-variant-card ${outOfStock ? 'is-out-of-stock' : ''} ${addedQty > 0 ? 'is-added' : ''}`.trim()}
                    onClick={() => handlePickVariant(product)}
                  >
                    <div className="pos-variant-card-top">
                      <div className="pos-variant-card-title-wrap">
                        {colorHex ? (
                          <span
                            className="pos-variant-color-dot"
                            style={{
                              backgroundColor: colorHex,
                              border: colorHex === '#ffffff' || colorHex === '#f5f0e6'
                                ? '1.5px solid #94a3b8'
                                : '1px solid rgba(15, 23, 42, 0.2)',
                            }}
                          />
                        ) : null}
                        <strong className="pos-variant-card-title" title={variantLabel}>
                          {variantLabel}
                        </strong>
                      </div>
                      {addedQty > 0 ? (
                        <span className="pos-variant-added-pill">+{addedQty}</span>
                      ) : !outOfStock ? (
                        <span className="pos-variant-card-plus" aria-hidden="true">
                          <PlusIcon size={12} strokeWidth={2.5} />
                        </span>
                      ) : null}
                    </div>

                    <div className="pos-variant-card-bottom">
                      <span className="pos-variant-card-stock" style={{ color: stockColor }}>
                        {stockLabel}
                      </span>
                      {!priceSummary.isUniformPrice ? (
                        <span className="pos-variant-card-price">
                          {formatCurrencyWithCode(price)}
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Compact Footer — shown only when Multi-Add mode is active */}
        {keepOpen ? (
          <div className="pos-inline-picker-footer">
            <span className="pos-inline-picker-footer-hint">
              {totalSessionAdded > 0
                ? t('pos.pos_inline_picker.session_added', `تمت إضافة ${totalSessionAdded} قطعة للسلة — استمر بالاختيار أو اضغط تم`)
                : t('pos.pos_inline_picker.multi_add_active_hint', 'وضع الإضافة المتعددة مفعل — انقر على أكثر من خيار ثم اضغط تم')}
            </span>
            <button
              type="button"
              className="pos-inline-picker-done-btn"
              onClick={handleClose}
            >
              <CheckIcon size={14} strokeWidth={2.5} />
              <span>
                {totalSessionAdded > 0
                  ? `${t('common.done', 'تم')} (${totalSessionAdded})`
                  : t('common.done_close', 'تم وإغلاق')}
              </span>
            </button>
          </div>
        ) : null}
      </section>
    </div>
  );

  return typeof document !== 'undefined'
    ? createPortal(pickerContent, document.body)
    : pickerContent;
}
