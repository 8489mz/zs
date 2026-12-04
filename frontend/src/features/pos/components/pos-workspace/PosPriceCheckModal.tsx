import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DialogShell } from '@/shared/components/dialog-shell';
import { Button } from '@/shared/ui/button';
import { PlusIcon, SearchIcon, TagIcon, TrashIcon, XIcon } from '@/shared/components/icons/AppIcons';
import { formatCurrencyWithCode } from '@/lib/format';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { currencyMoneyDigits } from '@/shared/utils/money';
import { getProductPrice, isServiceProduct } from '@/features/pos/lib/pos.domain';
import { matchProductByCode } from '@/features/pos/lib/pos-workspace.helpers';
import { getBarcodeLookupCandidates, remapArabicKeyboardToEnglish } from '@/features/pos/lib/pos-barcode-normalizer';
import { matchProductByWeightedCode, parseWeightedBarcode } from '@/features/pos/lib/weighted-barcode';
import { lookupProductByBarcodeFromStorage } from '@/features/pos/lib/pos-catalog-storage';
import { shouldShowPriceCheckNotFound } from './pos-price-check-not-found';
import { posApi } from '@/features/pos/api/pos.api';
import { useAuthStore } from '@/stores/auth-store';
import type { PosPriceType } from '@/features/pos/types/pos.types';
import type { AppSettings, Product } from '@/types/domain';
import {
  PosPriceCheckResultsView,
  type CheckedPriceEntry,
  type PriceCheckResult,
} from './PosPriceCheckResultsView';

export interface PosPriceCheckModalProps {
  open: boolean;
  onClose: () => void;
  products: Product[];
  priceType: PosPriceType;
  allowNegativeStockSales: boolean;
  settings?: Partial<AppSettings> | null;
  branchId?: string;
  locationId?: string;
  onAddProduct: (product: Product) => void;
  onAddRawCode?: (rawCode: string, matchedProducts?: Product[]) => boolean;
}

export function PosPriceCheckModal({
  open,
  onClose,
  products,
  priceType,
  allowNegativeStockSales,
  settings,
  branchId,
  locationId,
  onAddProduct,
  onAddRawCode,
}: PosPriceCheckModalProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const seqRef = useRef(0);
  const currentUser = useAuthStore((state) => state.user);
  const canViewWholesalePrice = currentUser?.role === 'admin' || currentUser?.role === 'super_admin';

  const [query, setQuery] = useState('');
  const [checkedItems, setCheckedItems] = useState<CheckedPriceEntry[]>([]);
  const [activeEntryId, setActiveEntryId] = useState<string | null>(null);
  const [notFoundQuery, setNotFoundQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);

  const digits = currencyMoneyDigits(settings?.currency || getGlobalSystemCurrency());

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setCheckedItems([]);
    setActiveEntryId(null);
    setNotFoundQuery('');
    setIsSearching(false);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const refocusInput = () => {
    window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
  };

  const liveSuggestions = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length < 2) return [];
    const matches: Product[] = [];
    for (let i = 0; i < products.length && matches.length < 6; i++) {
      const p = products[i];
      if (!p) continue;
      const name = String(p.name || '').toLowerCase();
      const barcode = String(p.barcode || '').toLowerCase();
      const sku = String(p.sku || '').toLowerCase();
      if (name.includes(trimmed) || barcode.includes(trimmed) || sku.includes(trimmed)) {
        matches.push(p);
      }
    }
    return matches;
  }, [products, query]);

  const computeEntryUnitPrice = (entry: PriceCheckResult): number =>
    getProductPrice(entry.product, priceType, 1, entry.multiplier || 1, digits);

  const computeEntryLineTotal = (entry: CheckedPriceEntry): number => {
    const unitPrice = computeEntryUnitPrice(entry);
    if (entry.weighted) {
      return entry.weighted.priceAmount !== undefined
        ? entry.weighted.priceAmount
        : Number((unitPrice * entry.weighted.quantity).toFixed(digits));
    }
    return Number((unitPrice * entry.qty).toFixed(digits));
  };

  const isEntryOutOfStock = (entry: PriceCheckResult): boolean => {
    const isService = isServiceProduct(entry.product) || Boolean(entry.product.hasBom);
    const stockNum = Number(entry.product.stock) || 0;
    return !allowNegativeStockSales && !isService && stockNum <= 0;
  };

  const selectAndRefocus = (next: PriceCheckResult) => {
    setCheckedItems((prev) => {
      if (!next.weighted) {
        const matchIndex = prev.findIndex(
          (item) =>
            !item.weighted &&
            String(item.product.id) === String(next.product.id) &&
            String(item.unitName || '') === String(next.unitName || '') &&
            (item.multiplier || 1) === (next.multiplier || 1),
        );
        if (matchIndex >= 0) {
          const existing = prev[matchIndex];
          const updated: CheckedPriceEntry = {
            ...existing,
            qty: existing.qty + 1,
            addedToCart: false,
            sourceCode: next.sourceCode || existing.sourceCode,
          };
          const remaining = prev.filter((_, idx) => idx !== matchIndex);
          setActiveEntryId(updated.entryId);
          return [updated, ...remaining];
        }
      }
      seqRef.current += 1;
      const entryId = `${next.product.id}-${Date.now()}-${seqRef.current}`;
      const created: CheckedPriceEntry = { ...next, entryId, qty: 1, addedToCart: false };
      setActiveEntryId(entryId);
      return [created, ...prev];
    });
    setNotFoundQuery('');
    setQuery('');
    refocusInput();
  };

  const resolveQuery = async (rawInput: string) => {
    const raw = rawInput.trim();
    if (!raw) return;
    setNotFoundQuery('');

    const remapped = remapArabicKeyboardToEnglish(raw);
    const candidates = remapped !== raw ? [raw, remapped] : [raw];
    for (const candidate of candidates) {
      const localMatch = matchProductByCode(products, candidate);
      if (localMatch.status === 'matched') {
        selectAndRefocus({
          product: localMatch.match.product,
          unitName: localMatch.match.unitName,
          multiplier: localMatch.match.multiplier || 1,
          sourceCode: candidate,
        });
        return;
      }
    }

    const weighted = parseWeightedBarcode(remapped, settings || null);
    if (weighted) {
      const weightedMatch = matchProductByWeightedCode(products, weighted.productCode);
      if (weightedMatch.status === 'matched') {
        selectAndRefocus({
          product: weightedMatch.match.product,
          unitName: weightedMatch.match.unitName,
          multiplier: 1,
          weighted,
          sourceCode: remapped,
        });
        return;
      }
    }

    const lowered = raw.toLowerCase();
    const textMatches = products.filter((p) => {
      const name = String(p.name || '').toLowerCase();
      const sku = String(p.sku || '').toLowerCase();
      return name.includes(lowered) || sku.includes(lowered);
    });
    if (textMatches.length === 1) {
      selectAndRefocus({ product: textMatches[0], multiplier: 1 });
      return;
    }

    setIsSearching(true);
    try {
      const activeTenantId = String(
        useAuthStore.getState().user?.tenantId || useAuthStore.getState().tenant?.id || '',
      ).trim();
      const lookupCodes = weighted ? [weighted.productCode] : getBarcodeLookupCandidates(remapped);
      let barcodeMatched = false;
      for (const code of lookupCodes) {
        let fetched: Product[] = [];
        try {
          fetched = await posApi.lookupProducts({ barcode: code, branchId, locationId, limit: 5 });
        } catch {
          const offlineItem = await lookupProductByBarcodeFromStorage(code, activeTenantId);
          if (offlineItem) fetched = [offlineItem];
        }
        if (weighted) {
          const wMatch = matchProductByWeightedCode(fetched, weighted.productCode);
          if (wMatch.status === 'matched') {
            selectAndRefocus({
              product: wMatch.match.product,
              unitName: wMatch.match.unitName,
              multiplier: 1,
              weighted,
              sourceCode: remapped,
            });
            barcodeMatched = true;
            break;
          }
        } else {
          const rMatch = matchProductByCode(fetched, code);
          if (rMatch.status === 'matched') {
            selectAndRefocus({
              product: rMatch.match.product,
              unitName: rMatch.match.unitName,
              multiplier: rMatch.match.multiplier || 1,
              sourceCode: code,
            });
            barcodeMatched = true;
            break;
          }
        }
      }
      // A name matching two or more products leaves visible
      // suggestions on screen, so the "not found" banner must not
      // show for it — only a query with no name match at all and a
      // failed barcode lookup may raise the banner.
      if (shouldShowPriceCheckNotFound(textMatches.length, barcodeMatched)) {
        setNotFoundQuery(raw);
      }
    } finally {
      setIsSearching(false);
      window.requestAnimationFrame(() => {
        inputRef.current?.focus({ preventScroll: true });
        inputRef.current?.select();
      });
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void resolveQuery(query);
  };

  const addSingleEntryToCart = (entry: CheckedPriceEntry) => {
    if (isEntryOutOfStock(entry)) return;
    const count = entry.weighted ? 1 : Math.max(1, entry.qty);
    for (let i = 0; i < count; i++) {
      if (entry.sourceCode && onAddRawCode) {
        const added = onAddRawCode(entry.sourceCode, [entry.product]);
        if (!added && !entry.weighted) onAddProduct(entry.product);
      } else {
        onAddProduct(entry.product);
      }
    }
  };

  const handleAddCheckedEntry = (entry: CheckedPriceEntry) => {
    if (isEntryOutOfStock(entry)) return;
    addSingleEntryToCart(entry);
    if (checkedItems.length === 1) {
      onClose();
      return;
    }
    setCheckedItems((prev) =>
      prev.map((item) => (item.entryId === entry.entryId ? { ...item, addedToCart: true } : item)),
    );
    refocusInput();
  };

  const handleAddAllToCart = () => {
    const eligible = checkedItems.filter((item) => !item.addedToCart && !isEntryOutOfStock(item));
    if (eligible.length === 0) return;
    for (let i = eligible.length - 1; i >= 0; i--) {
      addSingleEntryToCart(eligible[i]);
    }
    onClose();
  };

  const handleRemoveEntry = (entryId: string) => {
    setCheckedItems((prev) => {
      const next = prev.filter((item) => item.entryId !== entryId);
      if (activeEntryId === entryId) setActiveEntryId(next[0]?.entryId || null);
      return next;
    });
    refocusInput();
  };

  const handleClearList = () => {
    setCheckedItems([]);
    setActiveEntryId(null);
    setNotFoundQuery('');
    setQuery('');
    refocusInput();
  };

  if (!open) return null;

  const activeEntry = checkedItems.find((item) => item.entryId === activeEntryId) || checkedItems[0] || null;
  const indicativeTotal = checkedItems.reduce((sum, item) => sum + computeEntryLineTotal(item), 0);
  const totalPieces = checkedItems.reduce((sum, item) => sum + (item.weighted ? 1 : item.qty), 0);
  const eligibleToAddAllCount = checkedItems.filter((item) => !item.addedToCart && !isEntryOutOfStock(item)).length;

  return (
    <DialogShell
      open={open}
      onClose={onClose}
      width="min(820px, calc(100vw - 32px))"
      maxHeight="92vh"
      ariaLabel={t('pos.price_check_title', 'فحص السعر السريع')}
      zIndex={1180}
    >
      <div
        dir="rtl"
        style={{
          display: 'flex',
          flexDirection: 'column',
          background: '#ffffff',
          borderRadius: '14px',
          overflow: 'hidden',
          boxSizing: 'border-box',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            padding: '13px 20px',
            borderBottom: '1px solid #e2e8f0',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '11px' }}>
            <div
              style={{
                width: '36px',
                height: '36px',
                borderRadius: '10px',
                background: '#eef2ff',
                border: '1px solid #c7d2fe',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <TagIcon size={18} color="#170e5e" />
            </div>
            <div>
              <div style={{ fontSize: '16.5px', fontWeight: 800, color: '#0f172a', lineHeight: 1.25 }}>
                {t('pos.price_check_title', 'فحص السعر والرصيد السريع (F5)')}
              </div>
              <p style={{ margin: '2px 0 0', fontSize: '12.5px', color: '#64748b' }}>
                {t('pos.price_check_multi_subtitle', 'امسح صنفاً أو عدة أصناف متتالية لمعرفة السعر والإجمالي الاسترشادي دون التأثير على السلة أو رادار الكاشير')}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="standard-dialog-close-btn"
            aria-label={t('common.close', 'إغلاق')}
            onClick={onClose}
            style={{
              width: '32px',
              height: '32px',
              borderRadius: '50%',
              background: '#f1f5f9',
              border: '1px solid #e2e8f0',
              color: '#475569',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              padding: 0,
              flexShrink: 0,
            }}
          >
            <XIcon size={16} />
          </button>
        </div>

        <div style={{ padding: '14px 20px', display: 'flex', flexDirection: 'column', gap: '12px', overflow: 'hidden' }}>
          <form onSubmit={handleSubmit} style={{ display: 'flex', gap: '10px', position: 'relative' }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (notFoundQuery) setNotFoundQuery('');
                }}
                placeholder={t('pos.price_check_placeholder', 'اضرب الباركود أو اكتب اسم الصنف...')}
                style={{
                  width: '100%',
                  height: '44px',
                  padding: '8px 40px 8px 14px',
                  borderRadius: '10px',
                  border: '1.5px solid #cbd5e1',
                  fontSize: '15px',
                  fontWeight: 600,
                  color: '#0f172a',
                  outline: 'none',
                  boxSizing: 'border-box',
                }}
              />
              <span
                style={{
                  position: 'absolute',
                  right: '12px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: '#64748b',
                  display: 'inline-flex',
                  pointerEvents: 'none',
                }}
              >
                <SearchIcon size={17} />
              </span>
            </div>
            <Button
              type="submit"
              variant="primary"
              disabled={isSearching || !query.trim()}
              style={{ height: '44px', padding: '0 22px', fontSize: '14px', fontWeight: 700, flexShrink: 0 }}
            >
              {isSearching ? t('common.searching', 'جاري الفحص...') : t('pos.check_btn', 'فحص')}
            </Button>
          </form>

          {notFoundQuery ? (
            <div
              role="alert"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                padding: '9px 14px',
                borderRadius: '10px',
                background: '#fef2f2',
                border: '1px solid #fecaca',
                color: '#991b1b',
                fontSize: '13px',
                fontWeight: 600,
              }}
            >
              <span>
                {t('pos.price_check_not_found', 'لم يتم العثور على صنف مطابق')} — {t('pos.price_check_not_found_code', 'الكود الممسوح:')}{' '}
                <strong dir="ltr">{notFoundQuery}</strong>
              </span>
              <button
                type="button"
                onClick={() => {
                  setNotFoundQuery('');
                  refocusInput();
                }}
                style={{ background: 'transparent', border: 'none', color: '#991b1b', cursor: 'pointer', padding: '2px', display: 'inline-flex' }}
                aria-label={t('common.close', 'إغلاق')}
              >
                <XIcon size={14} />
              </button>
            </div>
          ) : null}

          {liveSuggestions.length > 0 && (
            <div
              className="thin-scrollbar"
              style={{
                maxHeight: '136px',
                overflowY: 'auto',
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                background: '#f8fafc',
                padding: '5px',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
              }}
            >
              {liveSuggestions.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => selectAndRefocus({ product: p, multiplier: 1 })}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    border: '1px solid #e2e8f0',
                    background: '#ffffff',
                    cursor: 'pointer',
                    textAlign: 'right',
                  }}
                >
                  <span style={{ fontSize: '13.5px', fontWeight: 700, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {p.name}
                  </span>
                  <span style={{ fontSize: '14px', fontWeight: 800, color: '#170e5e', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                    {formatCurrencyWithCode(getProductPrice(p, priceType, 1, 1, digits))}
                  </span>
                </button>
              ))}
            </div>
          )}

          <PosPriceCheckResultsView
            checkedItems={checkedItems}
            activeEntry={activeEntry}
            priceType={priceType}
            digits={digits}
            canViewWholesalePrice={canViewWholesalePrice}
            computeEntryUnitPrice={computeEntryUnitPrice}
            computeEntryLineTotal={computeEntryLineTotal}
            isEntryOutOfStock={isEntryOutOfStock}
            onSelectEntry={(id) => {
              setActiveEntryId(id);
              refocusInput();
            }}
            onAddEntry={handleAddCheckedEntry}
            onRemoveEntry={handleRemoveEntry}
          />
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            padding: '12px 20px',
            borderTop: '1px solid #e2e8f0',
            background: '#f8fafc',
            flexWrap: 'wrap',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            {checkedItems.length > 0 ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: '8px',
                  background: '#ffffff',
                  border: '1px solid #cbd5e1',
                  borderRadius: '9px',
                  padding: '6px 14px',
                }}
              >
                <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#475569' }}>
                  إجمالي الفحص ({checkedItems.length} {checkedItems.length === 1 ? 'صنف' : 'أصناف'} · {totalPieces} {totalPieces === 1 ? 'قطعة' : 'قطع'}):
                </span>
                <span style={{ fontSize: '18px', fontWeight: 900, color: '#170e5e', fontVariantNumeric: 'tabular-nums' }}>
                  {formatCurrencyWithCode(indicativeTotal)}
                </span>
              </div>
            ) : (
              <span style={{ fontSize: '12.5px', color: '#64748b' }}>
                الفحص لا يضيف للسلة ولا يُسجّل أي حذف في رادار الكاشير
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {checkedItems.length > 0 ? (
              <Button
                type="button"
                variant="secondary"
                onClick={handleClearList}
                style={{ height: '38px', padding: '0 14px', fontSize: '13px', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <TrashIcon size={14} />
                <span>تفريغ الفحص</span>
              </Button>
            ) : null}
            {eligibleToAddAllCount > 0 ? (
              <Button
                type="button"
                variant="primary"
                onClick={handleAddAllToCart}
                style={{ height: '38px', padding: '0 18px', fontSize: '13px', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <PlusIcon size={14} />
                <span>
                  {checkedItems.length === 1
                    ? t('pos.add_to_cart_action', 'إضافة للسلة')
                    : `إضافة الكل للسلة (${eligibleToAddAllCount})`}
                </span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              onClick={onClose}
              style={{ height: '38px', padding: '0 16px', fontSize: '13px', fontWeight: 700 }}
            >
              {t('common.close_esc', 'إغلاق (Esc)')}
            </Button>
          </div>
        </div>
      </div>
    </DialogShell>
  );
}
