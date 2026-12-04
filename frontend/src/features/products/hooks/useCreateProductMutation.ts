import { useMutation, useQueryClient } from '@tanstack/react-query';
import { invalidateCatalogDomain } from '@/app/query-invalidation';
import { productsApi } from '@/features/products/api/products.api';
import { bomsApi } from '@/shared/api/boms.api';
import { extractCreatedEntityId } from '@/lib/api/extract-created-entity-id';
import { getFriendlyApiErrorMessage } from '@/lib/errors';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { normalizeArabicInput, normalizeArabicSearchKey } from '@/lib/arabic-normalization';
import type { ProductUnit } from '@/types/domain';
import type { ProductFormOutput } from '@/features/products/schemas/product.schema';
import { normalizeProductUnits } from '@/features/products/components/ProductUnitsEditor';
import { normalizeNumericStyleCode } from '@/features/products/lib/style-code';
import { splitFashionTokens, type FashionVariantDraft } from '@/features/products/components/fashion-variants.utils';

/** Sentinel thrown when the user declines the zero-price confirm: the
 * save is aborted silently (no error toast for a deliberate cancel). */
export const ZERO_PRICE_CONFIRM_DECLINED = 'ZERO_PRICE_CONFIRM_DECLINED';

export type ZeroPricePayloadShape = {
  itemType?: string;
  retailPrice?: number | null;
  wholesalePrice?: number | null;
  halfWholesalePrice?: number | null;
  creditPrice?: number | null;
  fashionVariants?: Array<{ retailPrice?: number | null; wholesalePrice?: number | null } & Record<string, unknown>>;
};

// INV-PRODUCT-ZERO-PRICE-WARN: the client mirror of the server gate —
// the payload has no selling price when every sale tier (retail,
// wholesale, half-wholesale, credit) is 0 or unset, checked per
// fashion draft (a variant's own retail/wholesale counts for it, and
// the parent half-wholesale/credit carry into every draft). Raw
// materials are never sold and carry no selling tiers by design.
export function isZeroPriceProductPayload(payload: ZeroPricePayloadShape): boolean {
  if (payload.itemType === 'raw_material') return false;
  const tierIsZero = (value: number | null | undefined) => value == null || Number(value) <= 0;
  if (!tierIsZero(payload.halfWholesalePrice) || !tierIsZero(payload.creditPrice)) return false;
  const variants = Array.isArray(payload.fashionVariants) ? payload.fashionVariants : [];
  if (!variants.length) return tierIsZero(payload.retailPrice) && tierIsZero(payload.wholesalePrice);
  return variants.every(
    (variant) =>
      tierIsZero(variant.retailPrice ?? payload.retailPrice) &&
      tierIsZero(variant.wholesalePrice ?? payload.wholesalePrice),
  );
}

export type ProductFormValues = ProductFormOutput & {
  units?: ProductUnit[];
  fashionVariantRows?: FashionVariantDraft[];
  groupedEntryEnabled?: boolean;
};

function buildFashionVariants(values: ProductFormValues) {
  const seededRows = Array.isArray(values.fashionVariantRows)
    ? values.fashionVariantRows
        .map((row) => ({
          color: normalizeArabicInput(row.color),
          size: normalizeArabicInput(row.size),
          barcode: String(row.barcode || '').trim(),
          stock: Math.max(0, Number(row.stock || 0)),
          costPrice: row.costPrice !== undefined && row.costPrice !== null && !isNaN(Number(row.costPrice)) && Number(row.costPrice) >= 0 ? Number(row.costPrice) : undefined,
          retailPrice: row.retailPrice !== undefined && row.retailPrice !== null && !isNaN(Number(row.retailPrice)) && Number(row.retailPrice) >= 0 ? Number(row.retailPrice) : undefined,
          wholesalePrice: row.wholesalePrice !== undefined && row.wholesalePrice !== null && !isNaN(Number(row.wholesalePrice)) && Number(row.wholesalePrice) >= 0 ? Number(row.wholesalePrice) : undefined,
          minStock: row.minStock !== undefined && row.minStock !== null && !isNaN(Number(row.minStock)) && Number(row.minStock) >= 0 ? Number(row.minStock) : undefined,
          sku: row.sku ? String(row.sku).trim() : undefined,
          imageUrl: row.imageUrl ? String(row.imageUrl).trim() : undefined,
        }))
        .filter((row) => row.color || row.size)
    : [];
  if (seededRows.length) {
    const seen = new Set<string>();
    for (const row of seededRows) {
      const key = `${normalizeArabicSearchKey(row.color)}::${normalizeArabicSearchKey(row.size)}`;
      if (seen.has(key)) throw new Error('يوجد لون ومقاس مكرر؛ صحح الصفوف قبل الحفظ');
      seen.add(key);
    }
    return seededRows;
  }
  const colors = splitFashionTokens(values.fashionColors);
  const sizes = splitFashionTokens(values.fashionSizes);
  const defaultStock = Number(values.variantStock || 0);
  const normalizedColors = colors.length ? colors : [''];
  const normalizedSizes = sizes.length ? sizes : [''];
  return normalizedColors.flatMap((color) => normalizedSizes.map((size) => ({ color, size, barcode: '', stock: defaultStock }))).filter((row) => row.color || row.size);
}

export function buildProductPayload(values: ProductFormValues) {
  const itemKind = values.itemKind === 'fashion' ? 'fashion' : 'standard';
  const groupedEntryEnabled = Boolean(values.groupedEntryEnabled || itemKind === 'fashion');
  const units = groupedEntryEnabled
    ? [{ name: 'قطعة', multiplier: 1, barcode: '', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true }]
    : normalizeProductUnits(values.units, values.barcode || '').map((unit, index) => ({
        name: unit.name || (index === 0 ? 'قطعة' : ''),
        multiplier: Number(unit.multiplier || 1) || 1,
        barcode: unit.barcode || (index === 0 ? values.barcode || '' : ''),
        isBaseUnit: Boolean(unit.isBaseUnit),
        isSaleUnit: Boolean(unit.isSaleUnit),
        isPurchaseUnit: Boolean(unit.isPurchaseUnit)
      }));

  const fashionVariants = groupedEntryEnabled ? buildFashionVariants(values) : [];

  return {
    name: normalizeArabicInput(values.name),
    // INV-PRODUCTS-WORKSPACE-SAVE: the English name must travel with the
    // create payload — this builder used to rebuild the body field-by-field
    // and never copy values.nameEn, so the backend stored NULL and the field
    // came back empty on first edit (and an edit-save then wiped it).
    nameEn: values.nameEn?.trim() || undefined,
    barcode: groupedEntryEnabled ? '' : (values.barcode || ''),
    itemType: values.itemType || 'product',
    itemKind,
    styleCode: groupedEntryEnabled ? normalizeNumericStyleCode(values.styleCode || '') : (values.styleCode || ''),
    color: groupedEntryEnabled ? '' : normalizeArabicInput(values.color || ''),
    size: groupedEntryEnabled ? '' : normalizeArabicInput(values.size || ''),
    costPrice: Number(values.costPrice || 0),
    retailPrice: Number(values.retailPrice || 0),
    wholesalePrice: Number(values.wholesalePrice || 0),
    // INV-PRODUCT-EDIT-HALF-WHOLESALE: the create form rendered the
    // half-wholesale field but this builder never copied it, so a price
    // entered at creation was silently lost. Omitted when unset (mirrors
    // creditPrice), so the backend stores "not set" and sale paths fall
    // back to wholesale.
    halfWholesalePrice: values.halfWholesalePrice != null && Number(values.halfWholesalePrice) > 0 ? Number(values.halfWholesalePrice) : undefined,
    creditPrice: values.creditPrice != null && Number(values.creditPrice) > 0 ? Number(values.creditPrice) : undefined,
    consumerPrice: values.consumerPrice != null && Number(values.consumerPrice) > 0 ? Number(values.consumerPrice) : undefined,
    stock: groupedEntryEnabled ? 0 : Number(values.stock || 0),
    minStock: Number(values.minStock || 0),
    categoryId: values.categoryId ? Number(values.categoryId) : undefined,
    supplierId: values.supplierId ? Number(values.supplierId) : undefined,
    warehouseId: values.warehouseId ? Number(values.warehouseId) : undefined,
    binLocation: normalizeArabicInput(values.binLocation || ''),
    notes: normalizeArabicInput(values.notes || ''),
    icon: values.icon || undefined,
    expiryDate: values.expiryDate || values.metadata?.expiryDate || undefined,
    metadata: values.expiryDate ? { ...(values.metadata || {}), expiryDate: values.expiryDate } : values.metadata,
    units,
    customerPrices: [],
    fashionVariants,
  };
}

export function useCreateProductMutation(onSuccess?: (productId: string, name: string) => void) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (values: ProductFormValues) => {
      const payload = buildProductPayload(values);
      // INV-PRODUCT-ZERO-PRICE-WARN: explicit confirm before a
      // price-less product is created; the server refuses the same
      // payload without confirmZeroPrice.
      if (isZeroPriceProductPayload(payload)) {
        const confirmed = await systemConfirm({
          title: 'صنف بلا سعر بيع',
          message:
            'كل مستويات البيع (قطاعي / جملة / نصف جملة / آجل) صفر أو غير مضبوطة لهذا الصنف. سيُحفظ الصنف بلا سعر بيع ولن يمكن بيعه بسعر من الفان أو الكاشير — هل تريد المتابعة؟',
          confirmText: 'نعم، حفظ بلا سعر',
          cancelText: 'تراجع',
          variant: 'warning',
        });
        if (!confirmed) throw new Error(ZERO_PRICE_CONFIRM_DECLINED);
        (payload as Record<string, unknown>).confirmZeroPrice = true;
      }
      const result = await productsApi.create(payload);
      const productId = extractCreatedEntityId(result);

      if (values.isCombo && values.comboComponents && values.comboComponents.length > 0 && productId) {
        await bomsApi.create({
          productId: Number(productId),
          quantity: 1,
          overheadCost: 0,
          lines: values.comboComponents.map(comp => ({
            componentProductId: comp.productId,
            quantity: comp.quantity,
            unitName: 'قطعة',
            expectedCost: 0,
            unitMultiplier: 1,
            wastePercentage: 0
          }))
        });
      }

      return result;
    },
    onSuccess: (result, variables) => {
      // INV-PRODUCTS-WORKSPACE-SAVE: never await the invalidations here.
      // In TanStack Query v5 isPending stays true through onSuccess, so the
      // save button kept showing "جارٍ الحفظ..." while five refetchType:
      // 'all' invalidations re-ran the full-catalog list (11 sequential
      // pageSize-1000 GETs) in the background. Fire-and-forget with the
      // default refetchType ('active') instead: mounted queries refetch now,
      // the list is stale-marked and refetches on remount, and the spinner
      // ends with the save itself.
      void invalidateCatalogDomain(queryClient, { includeProducts: true, includeCategories: true });
      void queryClient.invalidateQueries({ queryKey: ['storefront-catalog'] });
      void queryClient.invalidateQueries({ queryKey: ['storefront-info'] });
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      void queryClient.invalidateQueries({ queryKey: ['products', 'pos'] });
      const productId = extractCreatedEntityId(result);
      if (productId) {
        onSuccess?.(productId, variables.name);
      } else {
        onSuccess?.('', variables.name);
      }
    },
    onError: (error) => {
      // A declined zero-price confirm aborts the save silently: the
      // user already chose to stop, so no error toast.
      if (error instanceof Error && error.message === ZERO_PRICE_CONFIRM_DECLINED) return;
      const msg = getFriendlyApiErrorMessage(error, 'تعذر حفظ الصنف. برجاء التحقق من صحة البيانات والمحاولة مرة أخرى.');
      toast.error(msg);
    }
  });
}
