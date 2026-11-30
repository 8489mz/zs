import { useTranslation } from 'react-i18next';
import { Button } from '@/shared/ui/button';
import { CheckIcon, PlusIcon, TagIcon, XIcon } from '@/shared/components/icons/AppIcons';
import { ProductIcon } from '@/shared/components/icons/product-svg-catalog';
import { formatCurrencyWithCode } from '@/lib/format';
import { getProductPrice, isServiceProduct } from '@/features/pos/lib/pos.domain';
import type { WeightedBarcodeParseResult } from '@/features/pos/lib/weighted-barcode';
import type { PosPriceType } from '@/features/pos/types/pos.types';
import type { Product } from '@/types/domain';
import type { MoneyDigits } from '@/shared/utils/money';

export interface PriceCheckResult {
  product: Product;
  unitName?: string | null;
  multiplier: number;
  weighted?: WeightedBarcodeParseResult | null;
  sourceCode?: string;
}

export interface CheckedPriceEntry extends PriceCheckResult {
  entryId: string;
  qty: number;
  addedToCart: boolean;
}

interface PosPriceCheckResultsViewProps {
  checkedItems: CheckedPriceEntry[];
  activeEntry: CheckedPriceEntry | null;
  priceType: PosPriceType;
  digits: MoneyDigits;
  canViewWholesalePrice: boolean;
  computeEntryUnitPrice: (entry: PriceCheckResult) => number;
  computeEntryLineTotal: (entry: CheckedPriceEntry) => number;
  isEntryOutOfStock: (entry: PriceCheckResult) => boolean;
  onSelectEntry: (entryId: string) => void;
  onAddEntry: (entry: CheckedPriceEntry) => void;
  onRemoveEntry: (entryId: string) => void;
}

export function PosPriceCheckResultsView({
  checkedItems,
  activeEntry,
  priceType,
  digits,
  canViewWholesalePrice,
  computeEntryUnitPrice,
  computeEntryLineTotal,
  isEntryOutOfStock,
  onSelectEntry,
  onAddEntry,
  onRemoveEntry,
}: PosPriceCheckResultsViewProps) {
  const { t } = useTranslation();
  const checkedProduct = activeEntry?.product || null;
  const activeUnitPrice = activeEntry ? computeEntryUnitPrice(activeEntry) : 0;
  const activeLineTotal = activeEntry ? computeEntryLineTotal(activeEntry) : 0;
  const retailUnitPrice = checkedProduct
    ? getProductPrice(checkedProduct, 'retail', 1, activeEntry?.multiplier || 1, digits)
    : 0;
  const wholesaleUnitPrice =
    canViewWholesalePrice && checkedProduct && Number(checkedProduct.wholesalePrice || 0) > 0
      ? getProductPrice(checkedProduct, 'wholesale', 1, activeEntry?.multiplier || 1, digits)
      : 0;
  const isService = checkedProduct ? isServiceProduct(checkedProduct) || Boolean(checkedProduct.hasBom) : false;
  const stockNum = checkedProduct ? Number(checkedProduct.stock) || 0 : 0;
  const isOutOfStock = Boolean(activeEntry && isEntryOutOfStock(activeEntry));
  const variantMeta = checkedProduct
    ? [checkedProduct.color, checkedProduct.size, activeEntry?.unitName].filter(Boolean).join(' / ')
    : '';
  const tierLabel =
    priceType === 'wholesale'
      ? t('pos.wholesale_price', 'سعر الجملة')
      : priceType === 'half_wholesale'
        ? t('pos.half_wholesale_price', 'سعر نصف الجملة')
        : priceType === 'credit'
          ? t('pos.credit_price', 'سعر الآجل')
          : t('pos.retail_price', 'سعر القطاعي');

  if (!activeEntry || !checkedProduct) {
    return (
      <div
        style={{
          minHeight: '300px',
          borderRadius: '12px',
          border: '1px solid #e2e8f0',
          background: '#f8fafc',
          padding: '14px 16px',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          gap: '8px',
          textAlign: 'center',
          color: '#64748b',
          boxSizing: 'border-box',
        }}
      >
        <div
          style={{
            width: '48px',
            height: '48px',
            borderRadius: '12px',
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#170e5e',
          }}
        >
          <TagIcon size={22} />
        </div>
        <strong style={{ fontSize: '15.5px', color: '#334155', fontWeight: 800 }}>
          {t('pos.price_check_ready', 'جاهز لفحص الأسعار')}
        </strong>
        <span style={{ fontSize: '13px', maxWidth: '460px', lineHeight: 1.5 }}>
          {t('pos.price_check_ready_multi_hint', 'اضرب باركود صنف واحد أو عدة أصناف متتالية لعرض السعر والرصيد والإجمالي الاسترشادي فوراً دون إضافتها للسلة')}
        </span>
      </div>
    );
  }

  return (
    <div
      style={{
        minHeight: '300px',
        borderRadius: '12px',
        border: '1px solid #e2e8f0',
        background: '#f8fafc',
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-start',
        gap: '12px',
        boxSizing: 'border-box',
      }}
    >
      {/* Featured Active / Latest Scanned Item Card */}
      <div
        style={{
          background: '#ffffff',
          border: '1.5px solid #cbd5e1',
          borderRadius: '12px',
          padding: '14px 16px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flex: '1 1 320px', minWidth: 0 }}>
          {checkedProduct.imageUrl ? (
            <img
              src={checkedProduct.imageUrl}
              alt={checkedProduct.name}
              style={{
                width: '58px',
                height: '58px',
                borderRadius: '12px',
                objectFit: 'contain',
                background: '#ffffff',
                border: '1px solid #e2e8f0',
                flexShrink: 0,
              }}
            />
          ) : (
            <div
              style={{
                width: '58px',
                height: '58px',
                borderRadius: '12px',
                background: '#eef2ff',
                border: '1px solid #c7d2fe',
                color: '#170e5e',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <ProductIcon name={(checkedProduct.icon as any) || 'box-package'} size={28} />
            </div>
          )}
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: '17px', fontWeight: 800, color: '#0f172a', lineHeight: 1.35 }}>
              {checkedProduct.name}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '6px' }}>
              {checkedProduct.barcode || checkedProduct.sku ? (
                <span
                  style={{
                    fontSize: '12px',
                    fontWeight: 700,
                    color: '#475569',
                    background: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: '6px',
                    padding: '2px 8px',
                    fontFamily: 'monospace',
                  }}
                >
                  {checkedProduct.barcode || checkedProduct.sku}
                </span>
              ) : null}
              {variantMeta ? (
                <span
                  style={{
                    fontSize: '12px',
                    fontWeight: 700,
                    color: '#1d4ed8',
                    background: '#eff6ff',
                    border: '1px solid #bfdbfe',
                    borderRadius: '6px',
                    padding: '2px 8px',
                  }}
                >
                  {variantMeta}
                </span>
              ) : null}
              <span
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  borderRadius: '6px',
                  padding: '2px 9px',
                  background: isOutOfStock
                    ? '#fef2f2'
                    : stockNum > 0 && stockNum <= 2 && !isService
                      ? '#fffbeb'
                      : '#ecfdf5',
                  color: isOutOfStock
                    ? '#dc2626'
                    : stockNum > 0 && stockNum <= 2 && !isService
                      ? '#b45309'
                      : '#15803d',
                  border: isOutOfStock
                    ? '1px solid #fecaca'
                    : stockNum > 0 && stockNum <= 2 && !isService
                      ? '1px solid #fde68a'
                      : '1px solid #bbf7d0',
                }}
              >
                {isService
                  ? t('pos.service_available', 'خدمة متاحة')
                  : isOutOfStock
                    ? t('pos.out_of_stock', 'نفد من المخزون')
                    : `${t('pos.available_stock', 'متوفر')}: ${stockNum}`}
              </span>
              {!activeEntry.weighted && activeEntry.qty > 1 ? (
                <span
                  style={{
                    fontSize: '12px',
                    fontWeight: 800,
                    color: '#170e5e',
                    background: '#eef2ff',
                    border: '1px solid #c7d2fe',
                    borderRadius: '6px',
                    padding: '2px 8px',
                  }}
                >
                  × {activeEntry.qty}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: '6px',
            flexShrink: 0,
            borderRight: '1px solid #f1f5f9',
            paddingRight: '14px',
          }}
        >
          <div style={{ fontSize: '12px', fontWeight: 700, color: '#64748b' }}>
            {activeEntry.weighted
              ? `${t('pos.weighted_sticker_total', 'إجمالي استيكر الميزان')} (${activeEntry.weighted.quantity.toFixed(3)} × ${formatCurrencyWithCode(activeUnitPrice)})`
              : tierLabel}
          </div>
          <div
            style={{
              fontSize: '32px',
              fontWeight: 900,
              color: '#170e5e',
              lineHeight: 1.1,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {formatCurrencyWithCode(activeEntry.weighted ? activeLineTotal : activeUnitPrice)}
          </div>
          {!activeEntry.weighted && activeEntry.qty > 1 ? (
            <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155', fontVariantNumeric: 'tabular-nums' }}>
              إجمالي ({activeEntry.qty}): <strong>{formatCurrencyWithCode(activeLineTotal)}</strong>
            </div>
          ) : null}
          {priceType !== 'retail' && retailUnitPrice > 0 ? (
            <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
              {t('pos.retail_price', 'سعر القطاعي')}: <strong>{formatCurrencyWithCode(retailUnitPrice)}</strong>
            </div>
          ) : null}
          {canViewWholesalePrice &&
          priceType === 'retail' &&
          wholesaleUnitPrice > 0 &&
          wholesaleUnitPrice !== retailUnitPrice ? (
            <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
              {t('pos.wholesale_price', 'سعر الجملة')}: <strong>{formatCurrencyWithCode(wholesaleUnitPrice)}</strong>
            </div>
          ) : null}

          <div style={{ marginTop: '4px' }}>
            {activeEntry.addedToCart ? (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  color: '#15803d',
                  background: '#ecfdf5',
                  border: '1px solid #bbf7d0',
                  borderRadius: '8px',
                  padding: '5px 12px',
                }}
              >
                <CheckIcon size={14} />
                <span>أُضيف للسلة</span>
              </span>
            ) : (
              <Button
                type="button"
                variant="primary"
                disabled={isOutOfStock}
                onClick={() => onAddEntry(activeEntry)}
                style={{
                  height: '34px',
                  padding: '0 14px',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <PlusIcon size={14} />
                <span>{t('pos.add_to_cart_action', 'إضافة للسلة')}</span>
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Scanned Items List */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, minHeight: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#475569' }}>
            الأصناف المفحوصة في هذه الجلسة ({checkedItems.length})
          </span>
          <span style={{ fontSize: '12px', color: '#64748b' }}>
            امسح أي صنف إضافي ليظهر في القائمة ويُحسب الإجمالي تلقائياً
          </span>
        </div>

        <div
          className="thin-scrollbar"
          style={{
            maxHeight: '165px',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: '5px',
            paddingLeft: '2px',
          }}
        >
          {checkedItems.map((entry) => {
            const entryOut = isEntryOutOfStock(entry);
            const entryTotal = computeEntryLineTotal(entry);
            const isSelected = entry.entryId === activeEntry.entryId;
            return (
              <div
                key={entry.entryId}
                onClick={() => onSelectEntry(entry.entryId)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  padding: '8px 12px',
                  borderRadius: '9px',
                  background: isSelected ? '#eef2ff' : '#ffffff',
                  border: isSelected ? '1px solid #818cf8' : '1px solid #e2e8f0',
                  cursor: 'pointer',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                  <span
                    style={{
                      fontSize: '13.5px',
                      fontWeight: 700,
                      color: '#0f172a',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {entry.product.name}
                  </span>
                  {!entry.weighted && entry.qty > 1 ? (
                    <span
                      style={{
                        fontSize: '11.5px',
                        fontWeight: 800,
                        color: '#170e5e',
                        background: '#ffffff',
                        border: '1px solid #c7d2fe',
                        borderRadius: '6px',
                        padding: '1px 6px',
                        flexShrink: 0,
                      }}
                    >
                      × {entry.qty}
                    </span>
                  ) : null}
                  {entry.weighted ? (
                    <span
                      style={{
                        fontSize: '11.5px',
                        fontWeight: 700,
                        color: '#475569',
                        background: '#f1f5f9',
                        borderRadius: '6px',
                        padding: '1px 6px',
                        flexShrink: 0,
                      }}
                    >
                      {entry.weighted.quantity.toFixed(3)}
                    </span>
                  ) : null}
                  {entryOut ? (
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        color: '#dc2626',
                        background: '#fef2f2',
                        border: '1px solid #fecaca',
                        borderRadius: '5px',
                        padding: '1px 6px',
                        flexShrink: 0,
                      }}
                    >
                      نفد
                    </span>
                  ) : null}
                </div>

                <div
                  style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <span
                    style={{
                      fontSize: '14px',
                      fontWeight: 800,
                      color: '#170e5e',
                      fontVariantNumeric: 'tabular-nums',
                      minWidth: '88px',
                      textAlign: 'left',
                    }}
                  >
                    {formatCurrencyWithCode(entryTotal)}
                  </span>
                  {entry.addedToCart ? (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '3px',
                        fontSize: '11.5px',
                        fontWeight: 700,
                        color: '#15803d',
                        background: '#ecfdf5',
                        border: '1px solid #bbf7d0',
                        borderRadius: '6px',
                        padding: '3px 8px',
                      }}
                    >
                      <CheckIcon size={12} />
                      <span>أُضيف</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={entryOut}
                      onClick={() => onAddEntry(entry)}
                      title={t('pos.add_to_cart_action', 'إضافة للسلة')}
                      style={{
                        height: '28px',
                        padding: '0 10px',
                        borderRadius: '7px',
                        border: '1px solid #170e5e',
                        background: entryOut ? '#f1f5f9' : '#ffffff',
                        color: entryOut ? '#94a3b8' : '#170e5e',
                        fontSize: '12px',
                        fontWeight: 700,
                        cursor: entryOut ? 'not-allowed' : 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                      }}
                    >
                      <PlusIcon size={12} />
                      <span>إضافة</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onRemoveEntry(entry.entryId)}
                    title="حذف من قائمة الفحص"
                    aria-label="حذف من قائمة الفحص"
                    style={{
                      width: '28px',
                      height: '28px',
                      borderRadius: '7px',
                      border: '1px solid #e2e8f0',
                      background: '#ffffff',
                      color: '#64748b',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      padding: 0,
                    }}
                  >
                    <XIcon size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
