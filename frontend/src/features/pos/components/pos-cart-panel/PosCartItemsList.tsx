import { useRef, useState, useEffect, useCallback, useMemo } from 'react';
import { useCachedT } from '@/features/pos/lib/cached-t';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import { PosItemNotesDialog } from './PosItemNotesDialog';
import { PosCartItemRow } from './PosCartItemRow';
import { useIsMobile } from '@/shared/hooks/use-is-mobile';
import { useAuthStore } from '@/stores/auth-store';
import type { Product } from '@/types/domain';
import type { PosCartPanelProps } from './posCartPanel.types';
import { exactBaseQty } from '@/shared/utils/unit-base-qty';

export function PosCartItemsList({ cart, products, onNavigateToProducts, lastAddedLineKey, selectedLineKey, canApplyDiscount, allowNegativeStockSales, onQtyChange, onLineDiscountChange, onLineUnitChange, onItemNoteChange, onItemModifiersClick, onItemSeatChange, onEditProduct, onRemoveItem, onSelectLine, onChangeLineQtyByDelta, onAddLineSerial, onRemoveLineSerial, onFocusBarcodeEntry }: Pick<PosCartPanelProps, 'cart' | 'products' | 'onNavigateToProducts' | 'lastAddedLineKey' | 'selectedLineKey' | 'canApplyDiscount' | 'allowNegativeStockSales' | 'onQtyChange' | 'onLineDiscountChange' | 'onLineUnitChange' | 'onItemNoteChange' | 'onItemModifiersClick' | 'onItemSeatChange' | 'onEditProduct' | 'onRemoveItem' | 'onSelectLine' | 'onChangeLineQtyByDelta' | 'onAddLineSerial' | 'onRemoveLineSerial' | 'onFocusBarcodeEntry'>) {
  const __t = useCachedT();
  const t = useCachedT();
  const settingsQuery = useSettingsQuery();
  const isMobile = useIsMobile(900);
  const viewerRole = useAuthStore((s) => s.user?.role);
  const isAdminViewer = viewerRole === 'admin' || viewerRole === 'super_admin';
  const lockManualWeightedEdit = settingsQuery.data?.antiTheftLockWeightedManualEdit === true && !isAdminViewer;
  const productMap = useMemo(() => {
    const map = new Map<string, Product>();
    (products || []).forEach((p) => {
      map.set(String(p.id), p);
    });
    return map;
  }, [products]);
  const committedBaseByProduct = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of cart) {
      const pid = String(entry.productId);
      const mult = Number.isFinite(Number(entry.unitMultiplier)) && Number(entry.unitMultiplier) > 0
        ? Number(entry.unitMultiplier)
        : 1;
      map.set(pid, (map.get(pid) || 0) + exactBaseQty(Number(entry.qty || 0), mult));
    }
    return map;
  }, [cart]);
  const isRestaurant = settingsQuery.data?.restaurantModuleEnabled === true;
  const allowItemNotes =
    isRestaurant ||
    settingsQuery.data?.manufacturingModuleEnabled === true;
  const allowItemModifiers = isRestaurant;

  const [notesDialogItem, setNotesDialogItem] = useState<{ lineKey: string; name: string; nameEn?: string; notes: string } | null>(null);
  const containerRef = useRef<HTMLElement>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const registerRowRef = useCallback((lineKey: string, el: HTMLDivElement | null) => {
    if (el) rowRefs.current.set(lineKey, el);
    else rowRefs.current.delete(lineKey);
  }, []);
  const [containerWidth, setContainerWidth] = useState(() => {
    if (typeof window === 'undefined') return 380;
    return window.innerWidth <= 900 ? 380 : 0;
  });

  useEffect(() => {
    if (!lastAddedLineKey || typeof window === 'undefined') return undefined;
    const targetRow = rowRefs.current.get(lastAddedLineKey);
    if (!targetRow || typeof targetRow.scrollIntoView !== 'function') return undefined;
    const handle = window.requestAnimationFrame(() => {
      targetRow.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    return () => window.cancelAnimationFrame(handle);
  }, [lastAddedLineKey, cart.length]);

  const hasCartItems = cart.length > 0;
  useEffect(() => {
    if (isMobile || !containerRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width;
      if (w && w > 0) {
        setContainerWidth((prev) => (Math.abs(prev - w) > 4 ? w : prev));
      }
    });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [isMobile, hasCartItems]); // Re-attach only if cart toggles between empty/list

  const handleSelectLine = useCallback((lineKey: string) => onSelectLine(lineKey), [onSelectLine]);
  const handleEditProduct = useCallback((productId: string) => onEditProduct?.(productId), [onEditProduct]);
  const handleItemNoteChange = useCallback((lineKey: string, note: string) => onItemNoteChange(lineKey, note), [onItemNoteChange]);
  const handleItemModifiersClick = useCallback((lineKey: string) => onItemModifiersClick?.(lineKey), [onItemModifiersClick]);
  const handleItemSeatChange = useCallback((lineKey: string, seat?: number) => onItemSeatChange?.(lineKey, seat), [onItemSeatChange]);
  const handleQtyChange = useCallback((lineKey: string, qty: number) => onQtyChange(lineKey, qty), [onQtyChange]);
  const handleLineUnitChange = useCallback((lineKey: string, unitId: string) => onLineUnitChange?.(lineKey, unitId), [onLineUnitChange]);
  const handleChangeLineQtyByDelta = useCallback((lineKey: string, delta: number) => onChangeLineQtyByDelta?.(lineKey, delta), [onChangeLineQtyByDelta]);
  const handleAddLineSerial = useCallback((lineKey: string, serial: string) => onAddLineSerial?.(lineKey, serial), [onAddLineSerial]);
  const handleRemoveLineSerial = useCallback((lineKey: string, serial: string) => onRemoveLineSerial?.(lineKey, serial), [onRemoveLineSerial]);
  const handleRemoveItem = useCallback((lineKey: string) => onRemoveItem(lineKey), [onRemoveItem]);
  const handleOpenItemNotes = useCallback((it: any) => {
    setNotesDialogItem({
      lineKey: it.lineKey,
      name: it.name,
      nameEn: it.nameEn,
      notes: it.notes || '',
    });
  }, []);

  if (!cart.length) {
    return (
      <div
        className="pos-cart-empty-state"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '42px 20px',
          textAlign: 'center',
          minHeight: '280px',
          flex: 1,
          width: '100%',
          boxSizing: 'border-box',
        }}
      >
        <div
          style={{
            width: '64px',
            height: '64px',
            borderRadius: '20px',
            background: '#f1f5f9',
            border: '1px solid #e2e8f0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#64748b',
            marginBottom: '14px',
            boxShadow: '0 2px 8px rgba(0, 0, 0, 0.03)',
          }}
        >
          <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="9" cy="21" r="1"></circle>
            <circle cx="20" cy="21" r="1"></circle>
            <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"></path>
          </svg>
        </div>
        <strong style={{ fontSize: '15px', fontWeight: 800, color: '#0f172a', marginBottom: '6px' }}>
          {t('pos.cart_empty_title', 'السلة جاهزة لأول صنف')}
        </strong>
        <p
          style={{
            fontSize: '12.5px',
            color: '#64748b',
            maxWidth: '100%',
            lineHeight: 1.5,
            margin: isMobile && onNavigateToProducts ? '0 0 18px' : '0',
            whiteSpace: isMobile ? 'normal' : 'nowrap',
          }}
        >
          {t('pos.cart_empty_subtitle', 'اختر صنفاً من الكتالوج أو امسح الباركود لبدء الفاتورة')}
        </p>
        {isMobile && onNavigateToProducts ? (
          <button
            type="button"
            onClick={onNavigateToProducts}
            style={{
              background: '#170e5e',
              color: '#ffffff',
              border: 'none',
              borderRadius: '10px',
              padding: '10px 22px',
              fontSize: '13px',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              boxShadow: '0 4px 14px rgba(23, 14, 94, 0.22)',
            }}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 8l-9-5-9 5 9 5 9-5V8M12 13v8" />
            </svg>
            <span>{t('pos.cart_browse_products', 'استعراض الأصناف والبدء بالبيع')}</span>
          </button>
        ) : null}
      </div>
    );
  }

  let responsiveClass = '';
  if (isMobile) {
    responsiveClass = 'pos-cart-w440 pos-cart-mobile';
  } else if (containerWidth > 0) {
    if (containerWidth < 440) responsiveClass = 'pos-cart-w440';
    else if (containerWidth < 490) responsiveClass = 'pos-cart-w490';
    else if (containerWidth < 530) responsiveClass = 'pos-cart-w530';
    else if (containerWidth < 580) responsiveClass = 'pos-cart-w580';
  }
  const isPriceColumnHidden = isMobile || (containerWidth > 0 && containerWidth < 490);

  return (
    <section ref={containerRef} className={`pos-cart-table ${responsiveClass}`.trim()} aria-label={__t('pos.pos_cart_panel.pos_cart_items_list.s3', __t('pos.pos_cart_panel.pos_cart_items_list.s3', "عناصر السلة"))}>
      <div className="pos-cart-table-head" aria-hidden="true">
        <div className="pos-cart-col pos-cart-col-index" style={{ textAlign: 'center' }}>{t('pos.table_index', 'م')}</div>
        <div className="pos-cart-col pos-cart-col-product">{t('pos.table_item', 'الصنف')}</div>
        <div className="pos-cart-col pos-cart-col-qty" style={{ textAlign: 'center' }}>{t('pos.table_qty', 'الكمية')}</div>
        <div className="pos-cart-col pos-cart-col-price" style={{ textAlign: 'center' }}>{t('pos.table_price', 'السعر')}</div>
        <div className="pos-cart-col pos-cart-col-total" style={{ textAlign: 'center' }}>{t('pos.table_total', 'الإجمالي')}</div>
        <div className="pos-cart-col pos-cart-col-remove" style={{ textAlign: 'center' }}>{t('pos.table_remove', 'حذف')}</div>
      </div>

      <div className="list-stack pos-cart-list pos-cart-list-premium pos-cart-list-upgraded pos-cart-table-body">
        {cart.map((item, index) => {
          const isSelected = selectedLineKey === item.lineKey;
          const isRecent = lastAddedLineKey === item.lineKey;

          const matchedProduct = productMap.get(String(item.productId));
          const itemMult = Number.isFinite(Number(item.unitMultiplier)) && Number(item.unitMultiplier) > 0
            ? Number(item.unitMultiplier)
            : 1;
          const totalBaseForProduct = committedBaseByProduct.get(String(item.productId)) || 0;
          const otherBaseForProduct = Math.max(0, totalBaseForProduct - Number(item.qty || 0) * itemMult);
          const otherLinesQtyInUnit = otherBaseForProduct > 0
            ? Number((otherBaseForProduct / itemMult).toFixed(3))
            : 0;
          return (
            <PosCartItemRow
              key={item.lineKey}
              item={item}
              product={matchedProduct}
              index={index}
              isSelected={isSelected}
              isRecent={isRecent}
              otherLinesQtyInUnit={otherLinesQtyInUnit}
              allowItemNotes={allowItemNotes}
              allowItemModifiers={allowItemModifiers}
              isRestaurant={isRestaurant}
              isMobile={isMobile}
              showUnitPriceHint={isPriceColumnHidden}
              lockManualWeightedEdit={lockManualWeightedEdit}
              allowNegativeStockSales={allowNegativeStockSales}
              registerRowRef={registerRowRef}
              onSelectLine={handleSelectLine}
              onEditProduct={handleEditProduct}
              onItemNoteChange={handleItemNoteChange}
              onOpenItemNotes={handleOpenItemNotes}
              onItemModifiersClick={handleItemModifiersClick}
              onItemSeatChange={handleItemSeatChange}
              onQtyChange={handleQtyChange}
              onLineDiscountChange={onLineDiscountChange}
              onLineUnitChange={handleLineUnitChange}
              canApplyDiscount={canApplyDiscount}
              onChangeLineQtyByDelta={handleChangeLineQtyByDelta}
              onAddLineSerial={handleAddLineSerial}
              onRemoveLineSerial={handleRemoveLineSerial}
              onRemoveItem={handleRemoveItem}
              onFocusBarcodeEntry={onFocusBarcodeEntry}
            />
          );
        })}
        <div
          className="pos-cart-mobile-bottom-spacer"
          aria-hidden="true"
          style={{ width: '100%', flexShrink: 0, pointerEvents: 'none' }}
        />
      </div>

      {notesDialogItem && (
        <PosItemNotesDialog
          open={Boolean(notesDialogItem)}
          onClose={() => {
            setNotesDialogItem(null);
            onFocusBarcodeEntry?.();
          }}
          itemName={notesDialogItem.name}
          itemEnName={notesDialogItem.nameEn}
          initialNotes={notesDialogItem.notes}
          isRestaurant={isRestaurant}
          onSave={(newNotes) => {
            onItemNoteChange(notesDialogItem.lineKey, newNotes);
            setNotesDialogItem(null);
            onFocusBarcodeEntry?.();
          }}
        />
      )}
    </section>
  );
}

