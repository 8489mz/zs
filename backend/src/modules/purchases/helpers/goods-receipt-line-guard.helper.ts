import { BadRequestException } from '@nestjs/common';
import { sql } from '../../../database/kysely';

/**
 * A goods receipt posts accepted quantities straight into stock as base
 * units and carries no serial numbers, so it refuses (fail closed) every
 * line it cannot receive faithfully: services, serial-tracked products and
 * purchase-order lines entered in a multiplied unit.
 */
export async function assertGoodsReceiptLinesReceivable(
  trxOrDb: any,
  tenantId: string,
  lines: ReadonlyArray<{ productId: unknown; acceptedQty?: unknown; purchaseOrderItemId?: unknown }>,
): Promise<void> {
  const accepted = lines.filter((line) => Number(line.acceptedQty || 0) > 0);
  if (!accepted.length) return;

  const products = await trxOrDb
    .selectFrom('products')
    .select([
      'id',
      sql<string | null>`to_jsonb(products)->>'name'`.as('name'),
      sql<string | null>`to_jsonb(products)->>'item_type'`.as('item_type'),
      sql<string | null>`to_jsonb(products)->>'track_serials'`.as('track_serials'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', [...new Set(accepted.map((line) => Number(line.productId)))])
    .execute();
  const productById = new Map<number, any>(products.map((row: any) => [Number(row.id), row]));
  const nameOf = (productId: unknown) => productById.get(Number(productId))?.name || `رقم ${Number(productId)}`;

  for (const line of accepted) {
    const product = productById.get(Number(line.productId));
    if (product?.item_type === 'service') {
      throw new BadRequestException(
        `الصنف "${nameOf(line.productId)}" خدمة؛ الخدمات تُفوتر مباشرة ولا تُستلم في المخزن.`,
      );
    }
    if (String(product?.track_serials) === 'true') {
      throw new BadRequestException(
        `الصنف "${nameOf(line.productId)}" يتتبع السيريال؛ استلمه من فاتورة الشراء المباشرة أو استلام الفاتورة حيث تُدخل السيريالات.`,
      );
    }
  }

  const orderItemIds = [
    ...new Set(accepted.map((line) => Number(line.purchaseOrderItemId || 0)).filter((id) => id > 0)),
  ];
  if (!orderItemIds.length) return;
  const orderItems = await trxOrDb
    .selectFrom('purchase_order_items')
    .select([
      'id',
      'product_id',
      sql<string | null>`to_jsonb(purchase_order_items)->>'unit_multiplier'`.as('multiplier'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', orderItemIds)
    .execute();
  const multiplied = orderItems.find((item: any) => Number(item.multiplier ?? 1) !== 1);
  if (multiplied) {
    throw new BadRequestException(
      `الصنف "${nameOf(multiplied.product_id)}" مطلوب في أمر الشراء بوحدة مضاعفة؛ استلمه بالوحدة الأساسية أو من فاتورة الشراء المباشرة.`,
    );
  }
}
