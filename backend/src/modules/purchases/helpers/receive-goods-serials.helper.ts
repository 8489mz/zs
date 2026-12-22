import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import {
  assertSerialLocationBalance,
  countActiveSerialsAtLocation,
  lockSerialLocationBalance,
  resolveSerialLocationId,
} from '../../../common/utils/serial-location-balance.helper';


/**
 * Prompt 6 [P10] — serial/IMEI validation on goods receipt.
 * Normalised trim/upper; empty, in-receipt duplicates and serials
 * already in_stock for the tenant are refused. A serial-tracked
 * product must carry exactly one serial per base unit received;
 * an untracked product must carry none.
 */
export function normalizeReceiptSerials(raw: unknown): Array<{ serialNumber: string; imei2: string | null }> {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((entry) => {
    const serialNumber =
      typeof entry === 'string'
        ? entry.trim().toUpperCase()
        : String(
            (entry as { serialNumber?: unknown; serial?: unknown })?.serialNumber ??
              (entry as { serial?: unknown })?.serial ??
              '',
          )
            .trim()
            .toUpperCase();
    const imei2 =
      entry && typeof entry === 'object' && (entry as { imei2?: unknown }).imei2
        ? String((entry as { imei2?: unknown }).imei2)
            .trim()
            .toUpperCase()
        : null;
    return { serialNumber, imei2 };
  });
}

export async function validateReceiptSerials(
  trx: Kysely<Database>,
  params: {
    tenantId: string;
    productId: number;
    trackSerials: boolean;
    baseQty: number;
    serials: Array<{ serialNumber: string; imei2: string | null }>;
    seenAcrossReceipt: Set<string>;
  },
): Promise<void> {
  const { serials } = params;
  if (serials.some((s) => !s.serialNumber)) {
    throw new AppError('Serial number cannot be empty', 'RECEIPT_SERIAL_EMPTY', 400);
  }
  if (!params.trackSerials && serials.length > 0) {
    throw new AppError('Product does not track serials', 'RECEIPT_SERIALS_NOT_TRACKED', 400);
  }
  if (params.trackSerials) {
    if (!Number.isInteger(params.baseQty) || serials.length !== params.baseQty) {
      throw new AppError(
        `Serial-tracked receipt needs exactly ${params.baseQty} serials, got ${serials.length}`,
        'RECEIPT_SERIAL_COUNT_MISMATCH',
        422,
      );
    }
  }
  for (const serial of serials) {
    if (params.seenAcrossReceipt.has(serial.serialNumber)) {
      throw new AppError(`Duplicate serial ${serial.serialNumber} in receipt`, 'RECEIPT_SERIAL_DUPLICATE', 409);
    }
    params.seenAcrossReceipt.add(serial.serialNumber);
  }
  if (serials.length > 0) {
    const reg = await sql<{ reg: string | null }>`SELECT to_regclass('product_serials')::text AS reg`.execute(trx);
    if (reg.rows[0]?.reg) {
      const existing = await trx
        .selectFrom('product_serials')
        .select(['serial_number'])
        .where('tenant_id', '=', params.tenantId)
        .where('status', '=', 'in_stock')
        .where(sql<boolean>`UPPER(TRIM(serial_number)) IN (${sql.join(serials.map((s) => s.serialNumber))})`)
        .execute();
      if (existing.length > 0) {
        throw new AppError(
          `Serial ${String(existing[0].serial_number).trim().toUpperCase()} is already in stock`,
          'RECEIPT_SERIAL_ALREADY_IN_STOCK',
          409,
        );
      }
    }
  }
}

/** Prompt 6 [P10]: validate + insert serials for a purchase-create line. */
export async function insertValidatedPurchaseSerials(
  trx: Kysely<Database>,
  params: {
    tenantId: string;
    accountId: string;
    productId: number;
    trackSerials: boolean;
    baseQty: number;
    rawSerials: unknown;
    seenAcrossReceipt: Set<string>;
    branchId: number | null;
    locationId: number | null;
    costPrice: number;
    purchaseId: number;
    purchaseItemId: number | null;
  },
): Promise<void> {
  const serials = normalizeReceiptSerials(params.rawSerials);
  await validateReceiptSerials(trx, {
    tenantId: params.tenantId,
    productId: params.productId,
    trackSerials: params.trackSerials,
    baseQty: params.baseQty,
    serials,
    seenAcrossReceipt: params.seenAcrossReceipt,
  });
  if (serials.length === 0) return;
  // I11 closure: receipt serials land at a concrete location
  // (explicit, or the single active default; else reject).
  const locationId = await resolveSerialLocationId(trx, params.tenantId, params.locationId, params.branchId);
  const balance = await lockSerialLocationBalance(trx, {
    tenantId: params.tenantId,
    productId: params.productId,
    locationId,
  });
  assertSerialLocationBalance({
    mode: 'post-movement',
    existingActive: await countActiveSerialsAtLocation(trx, {
      tenantId: params.tenantId,
      productId: params.productId,
      locationId,
    }),
    newCount: serials.length,
    balance: balance == null ? null : balance + params.baseQty,
  });
  await trx
    .insertInto('product_serials')
    .values(
      serials.map((serial) => ({
        tenant_id: params.tenantId,
        account_id: params.accountId,
        product_id: params.productId,
        serial_number: serial.serialNumber,
        imei_2: serial.imei2,
        status: 'in_stock' as const,
        branch_id: params.branchId,
        location_id: locationId,
        cost_price: params.costPrice,
        purchase_id: params.purchaseId,
        purchase_item_id: params.purchaseItemId,
        warranty_end_date: null,
        notes: null,
      })),
    )
    .execute();
}
