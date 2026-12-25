import { validateVanOfflineCreatedAt } from '../van-offline-timestamps.helper';
import type { VanFraudRadarService } from './van-fraud-radar.service';

/**
 * Root guard for partial/absent radar deps.
 *
 * Production (Nest) always injects the real VanFraudRadarService, but
 * spec harnesses construct the van services with record-only stubs
 * (`{ recordSuspicionEvent }`) or via Object.create (no ctor, radar
 * undefined). The field-sale path calls validateOfflineCreatedAtOrRecord
 * and checkManyInvoicesSamePlace on EVERY sale, so a partial stub
 * crashed the sale with "not a function" before any gate ran.
 *
 * Normalizing once at the construction boundary keeps every consumer
 * safe without touching each spec: present methods are bound and used
 * as-is, missing signal methods become no-ops, and a missing
 * validateOfflineCreatedAtOrRecord falls back to the pure offline-stamp
 * gate (validateVanOfflineCreatedAt, unchanged bounds) plus the
 * date-change recording when that method exists — the gate's refusal
 * is never weakened, only the owner-radar recording is optional.
 */
export function normalizeVanFraudRadarService(
  radar: Partial<VanFraudRadarService> | null | undefined,
): VanFraudRadarService {
  if (
    radar &&
    typeof radar.recordSuspicionEvent === 'function' &&
    typeof radar.checkDateChangeAttempt === 'function' &&
    typeof radar.checkManyInvoicesSamePlace === 'function' &&
    typeof radar.validateOfflineCreatedAtOrRecord === 'function'
  ) {
    return radar as VanFraudRadarService;
  }

  const checkDateChangeAttempt =
    typeof radar?.checkDateChangeAttempt === 'function'
      ? radar.checkDateChangeAttempt.bind(radar)
      : async () => undefined;

  return {
    ...radar,
    recordSuspicionEvent:
      typeof radar?.recordSuspicionEvent === 'function'
        ? radar.recordSuspicionEvent.bind(radar)
        : async () => undefined,
    checkDateChangeAttempt,
    checkManyInvoicesSamePlace:
      typeof radar?.checkManyInvoicesSamePlace === 'function'
        ? radar.checkManyInvoicesSamePlace.bind(radar)
        : async () => undefined,
    validateOfflineCreatedAtOrRecord:
      typeof radar?.validateOfflineCreatedAtOrRecord === 'function'
        ? radar.validateOfflineCreatedAtOrRecord.bind(radar)
        : async (params: Parameters<VanFraudRadarService['validateOfflineCreatedAtOrRecord']>[0]) => {
            try {
              return validateVanOfflineCreatedAt(params.offlineCreatedAt);
            } catch (err) {
              await checkDateChangeAttempt(params);
              throw err;
            }
          },
  } as VanFraudRadarService;
}
