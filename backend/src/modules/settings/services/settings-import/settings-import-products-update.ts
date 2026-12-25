import { sql } from '../../../../database/kysely';
import { cleanString, type DbExecutor, type TenantScope } from './settings-import-shared';

/** First supplied, non-blank candidate; '' when the row does not carry the column. */
function presentCell(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    const text = cleanString(candidate);
    if (text) return text;
  }
  return '';
}

export function lockImportedProduct(trx: DbExecutor, scope: TenantScope, productId: number) {
  return trx
    .selectFrom('products')
    .select(['id', 'metadata', 'barcode', 'cost_price', 'stock_qty'])
    .where('id', '=', productId)
    .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
    .forUpdate()
    .executeTakeFirstOrThrow();
}

export interface ImportProductUpdateInput {
  row: Record<string, unknown>;
  lookup: Record<string, string>;
  pickCell: (lookup: Record<string, string>, aliases: string[]) => string;
  productName: string;
  arabicName: string;
  englishName: string;
  nameEn: string | null | undefined;
  barcode: string | null;
  categoryId: number | null;
  supplierId: number | null;
  rawType: string;
  itemType: 'raw_material' | 'service' | 'product';
  current: { cost_price: unknown; stock_qty: unknown };
}

/**
 * INV-IMPORT-UPDATE-PRESENT-ONLY: an update writes only the columns the
 * row actually carries. A missing or blank cell never zeroes or nulls a
 * stored value, and cost_price of a stocked item is never re-priced here.
 */
export function buildImportUpdatePatch(input: ImportProductUpdateInput): {
  patch: Record<string, unknown>;
  warnings: string[];
} {
  const { row, lookup, pickCell, productName, current } = input;
  const patch: Record<string, unknown> = {};
  const warnings: string[] = [];

  if (input.arabicName) patch.name = input.productName;
  if (input.englishName && input.nameEn) patch.name_en = input.nameEn;
  if (input.barcode) patch.barcode = input.barcode;
  if (input.categoryId != null) patch.category_id = input.categoryId;
  if (input.supplierId != null) patch.supplier_id = input.supplierId;
  if (input.rawType) patch.item_type = input.itemType;

  const numberCell = (label: string, raw: string): number | null => {
    if (!raw) return null;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
    warnings.push(`الصنف "${productName}": قيمة ${label} "${raw}" ليست رقماً، ولم يتم تغييرها.`);
    return null;
  };

  const retail = numberCell(
    'سعر البيع',
    presentCell(
      row.retailPrice,
      row.price,
      pickCell(lookup, ['سعر البيع', 'السعر', 'retailPrice', 'price', 'retail_price', 'تعريفة']),
    ),
  );
  if (retail != null) patch.retail_price = retail;

  const wholesale = numberCell(
    'سعر الجملة',
    presentCell(row.wholesalePrice, pickCell(lookup, ['سعر الجملة', 'الجملة', 'wholesalePrice', 'wholesale_price'])),
  );
  if (wholesale != null) patch.wholesale_price = wholesale;

  const minStock = numberCell(
    'حد الطلب',
    presentCell(
      row.minStockQty,
      row.minQty,
      pickCell(lookup, ['الحد الأدنى', 'حد الطلب', 'minStockQty', 'minQty', 'min_stock']),
    ),
  );
  if (minStock != null) patch.min_stock_qty = minStock;

  const notes = presentCell(row.notes, pickCell(lookup, ['ملاحظات', 'الوصف', 'notes', 'description']));
  if (notes) patch.notes = notes;

  const cost = numberCell(
    'التكلفة',
    presentCell(
      row.costPrice,
      row.cost,
      pickCell(lookup, ['سعر التكلفة', 'التكلفة', 'cost', 'costPrice', 'cost_price']),
    ),
  );
  if (cost != null && Math.abs(cost - Number(current.cost_price || 0)) > 0.000001) {
    if (Math.abs(Number(current.stock_qty || 0)) > 0.000001) {
      warnings.push(
        `الصنف "${productName}": لم يتم تغيير التكلفة لأن له رصيداً في المخزون. عدّل التكلفة من شاشة تعديل الصنف.`,
      );
    } else {
      patch.cost_price = cost;
    }
  }

  return { patch, warnings };
}
