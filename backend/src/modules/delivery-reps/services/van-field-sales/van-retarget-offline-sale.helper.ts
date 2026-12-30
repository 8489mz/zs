import { AppError } from '../../../../common/errors/app-error';
import type { ExecuteFieldSaleInternalPayload } from './van-field-sales-types';

/**
 * INV-VAN-QUARANTINED-SALE-RESOLUTION (2026-12-30 live Emad:
 * بشوى ماركت 2925 sale never recorded): an OFFLINE sale whose
 * trip closed before sync quarantined forever — retrying the
 * closed trip can never succeed, unlike collections which
 * already retarget. Post it onto the rep's latest open trip
 * on the SAME vehicle (goods physically left that van), with
 * the original trip named in the note. Online/keyless sales
 * keep the hard INVALID_TRIP refusal; clientTxId dedup in
 * field-sale.ts still returns the one original invoice.
 */
export async function retargetOfflineSaleToOpenTrip(
  anyDb: any,
  params: {
    tenantId: string;
    repId: number;
    trip: any;
    payload: ExecuteFieldSaleInternalPayload;
    offlineCreatedAt: Date | null;
  },
): Promise<{ trip: any; payload: ExecuteFieldSaleInternalPayload }> {
  const { tenantId, repId, trip, payload, offlineCreatedAt } = params;
  const openTrip =
    trip && offlineCreatedAt && payload.clientTxId
      ? await anyDb
          .selectFrom('van_sales_trips as vt')
          .leftJoin('stock_locations as van', (join: any) =>
            join.onRef('van.id', '=', 'vt.van_location_id').onRef('van.tenant_id', '=', 'vt.tenant_id'),
          )
          .select(['vt.id', 'vt.van_location_id', 'vt.status', 'van.branch_id as vanBranchId'])
          .where('vt.tenant_id', '=', tenantId)
          .where('vt.rep_id', '=', repId)
          .where('vt.status', '=', 'open')
          .where('vt.van_location_id', '=', trip.van_location_id)
          .orderBy('vt.id', 'desc')
          .executeTakeFirst()
      : null;
  if (!openTrip) {
    throw new AppError('رحلة التوزيع المحددة مغلقة أو غير صالحة', 'INVALID_TRIP', 400);
  }
  const originNote = `فاتورة أوفلاين من رحلة مقفولة رقم ${payload.tripId} رُحّلت على الرحلة المفتوحة رقم ${openTrip.id}`;
  return {
    trip: openTrip,
    payload: {
      ...payload,
      tripId: Number(openTrip.id),
      notes: payload.notes ? `${payload.notes} — ${originNote}` : originNote,
    },
  };
}
