import { sql, type Kysely, type Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import {
  hasSerialLocationColumn,
  resolveSerialReentryLocationId,
} from '../../../common/utils/serial-location-balance.helper';

/**
 * Sale-return serial re-entry: the exact sold serials on the sale
 * line go back in stock, stamped with a concrete location (stored,
 * else the sale's, else the single active default). A partial
 * return must name its serials; a named serial that was not sold
 * on this line (or was already returned) rejects the return.
 */
export async function restoreReturnedSerials(
  trx: Kysely<Database> | Transaction<Database>,
  params: {
    tenantId: string;
    productId: number;
    saleId: number;
    saleLineId: number;
    stockDelta: number;
    requestedSerials?: string[] | null;
  },
): Promise<void> {
  if (!Number.isInteger(params.stockDelta)) {
    throw new AppError('كمية المرتجع التسلسلي يجب أن تكون عدداً صحيحاً', 'RETURN_SERIAL_QUANTITY_INVALID', 400);
  }
  const soldSerials = await trx
    .selectFrom('product_serials')
    .select([
      'id',
      'serial_number',
      'imei_2',
      sql<string | null>`to_jsonb(product_serials)->>'location_id'`.as('location_id'),
    ])
    .where('tenant_id', '=', params.tenantId)
    .where('product_id', '=', params.productId)
    .where('sale_id', '=', params.saleId)
    .where('sale_item_id', '=', params.saleLineId)
    .where('status', '=', 'sold')
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  const requestedSerials = (params.requestedSerials || []).map((serial) => serial.trim().toLowerCase());
  if (requestedSerials.length === 0 && soldSerials.length !== params.stockDelta) {
    throw new AppError('حدد سيريالات القطع المراد إرجاعها جزئياً', 'RETURN_SERIALS_REQUIRED', 400);
  }
  const chosen =
    requestedSerials.length === 0
      ? soldSerials
      : soldSerials.filter(
          (row) =>
            requestedSerials.includes(row.serial_number.toLowerCase()) ||
            (row.imei_2 && requestedSerials.includes(row.imei_2.toLowerCase())),
        );
  if (
    chosen.length !== params.stockDelta ||
    (requestedSerials.length > 0 &&
      (requestedSerials.length !== chosen.length || new Set(requestedSerials).size !== requestedSerials.length))
  ) {
    throw new AppError('السيريال غير مباع في سطر الفاتورة أو تم إرجاعه سابقاً', 'RETURN_SERIAL_NOT_SOLD', 409);
  }
  const canStamp = await hasSerialLocationColumn(trx as Kysely<Database>);
  const reentryLocationId = canStamp
    ? await resolveSerialReentryLocationId(
        trx as Kysely<Database>,
        params.tenantId,
        chosen.map((row) => (row.location_id != null ? Number(row.location_id) : null)),
        params.saleId,
      )
    : null;
  await trx
    .updateTable('product_serials')
    .set({
      status: 'in_stock',
      sale_id: null,
      sale_item_id: null,
      ...(reentryLocationId != null ? { location_id: sql`coalesce(location_id, ${reentryLocationId})` } : {}),
      updated_at: sql`NOW()`,
    })
    .where('tenant_id', '=', params.tenantId)
    .where(
      'id',
      'in',
      chosen.map((row) => row.id),
    )
    .execute();
}
