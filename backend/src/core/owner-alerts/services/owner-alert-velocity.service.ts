import { Injectable } from '@nestjs/common';
import type { OwnerAlertShiftVelocitySummary, OwnerAlertVelocityKind } from '../../../common/utils/owner-alert.port';

interface ShiftVelocityBucket extends OwnerAlertShiftVelocitySummary {
  lastMilestoneByKind: Partial<Record<OwnerAlertVelocityKind, number>>;
  updatedAt: number;
}

export interface VelocityRecordResult {
  count: number;
  cumulativeAmount: number;
  crossedMilestone: number | null;
  shiftKey: string;
}

const MAX_BUCKETS = 10_000;
const BUCKET_TTL_MS = 24 * 60 * 60 * 1000;

function emptySummary(): OwnerAlertShiftVelocitySummary {
  return {
    cancelCount: 0,
    cancelTotal: 0,
    returnCount: 0,
    returnTotal: 0,
    discountCount: 0,
    discountTotal: 0,
    priceEditCount: 0,
    priceEditTotal: 0,
    negativeStockCount: 0,
    negativeStockTotal: 0,
  };
}

/**
 * Zero-DB-overhead in-memory shift velocity tracker (safe under O13 single-process PM2).
 * Counts small repeated suspicious actions per (tenant, user, shift) and emits a milestone
 * crossing only when count hits `limit`, `2*limit`, `3*limit`, etc.
 */
@Injectable()
export class OwnerAlertVelocityService {
  private readonly buckets = new Map<string, ShiftVelocityBucket>();

  private buildKey(
    tenantId: string,
    userId: number,
    shiftId?: number | null,
    fallbackDayKey?: string,
  ): {
    mapKey: string;
    shiftKey: string;
  } {
    const shiftKey =
      shiftId && Number.isFinite(shiftId) && shiftId > 0
        ? `shift:${shiftId}`
        : `day:${fallbackDayKey || new Date().toISOString().substring(0, 10)}`;
    return {
      mapKey: `${tenantId}:${userId}:${shiftKey}`,
      shiftKey,
    };
  }

  private pruneIfNeeded(now: number): void {
    if (this.buckets.size < MAX_BUCKETS) return;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt > BUCKET_TTL_MS) {
        this.buckets.delete(key);
      }
    }
    while (this.buckets.size >= MAX_BUCKETS) {
      const oldest = this.buckets.keys().next().value;
      if (!oldest) break;
      this.buckets.delete(oldest);
    }
  }

  recordEvent(params: {
    tenantId: string;
    userId: number;
    shiftId?: number | null;
    kind: OwnerAlertVelocityKind;
    amount: number;
    limit: number;
    fallbackDayKey?: string;
    nowMs?: number;
  }): VelocityRecordResult {
    const now = params.nowMs ?? Date.now();
    this.pruneIfNeeded(now);

    const { mapKey, shiftKey } = this.buildKey(params.tenantId, params.userId, params.shiftId, params.fallbackDayKey);
    let bucket = this.buckets.get(mapKey);
    if (!bucket || now - bucket.updatedAt > BUCKET_TTL_MS) {
      bucket = {
        ...emptySummary(),
        lastMilestoneByKind: {},
        updatedAt: now,
      };
      this.buckets.set(mapKey, bucket);
    }

    const safeAmount = Math.max(0, Number(params.amount || 0));
    let count = 0;
    let cumulativeAmount = 0;

    switch (params.kind) {
      case 'cancel':
        bucket.cancelCount += 1;
        bucket.cancelTotal += safeAmount;
        count = bucket.cancelCount;
        cumulativeAmount = bucket.cancelTotal;
        break;
      case 'return':
        bucket.returnCount += 1;
        bucket.returnTotal += safeAmount;
        count = bucket.returnCount;
        cumulativeAmount = bucket.returnTotal;
        break;
      case 'discount':
        bucket.discountCount += 1;
        bucket.discountTotal += safeAmount;
        count = bucket.discountCount;
        cumulativeAmount = bucket.discountTotal;
        break;
      case 'price_edit':
        bucket.priceEditCount += 1;
        bucket.priceEditTotal += safeAmount;
        count = bucket.priceEditCount;
        cumulativeAmount = bucket.priceEditTotal;
        break;
      case 'negative_stock':
        bucket.negativeStockCount += 1;
        bucket.negativeStockTotal += safeAmount;
        count = bucket.negativeStockCount;
        cumulativeAmount = bucket.negativeStockTotal;
        break;
    }

    bucket.updatedAt = now;

    const safeLimit = Math.max(1, Math.floor(Number(params.limit || 0)));
    const lastMilestone = bucket.lastMilestoneByKind[params.kind] ?? 0;
    let crossedMilestone: number | null = null;
    if (count >= safeLimit && count > lastMilestone && count % safeLimit === 0) {
      bucket.lastMilestoneByKind[params.kind] = count;
      crossedMilestone = count;
    }

    return {
      count,
      cumulativeAmount,
      crossedMilestone,
      shiftKey,
    };
  }

  peekShiftSummary(tenantId: string, userId: number, shiftId: number): OwnerAlertShiftVelocitySummary {
    const { mapKey } = this.buildKey(tenantId, userId, shiftId);
    const bucket = this.buckets.get(mapKey);
    if (!bucket) return emptySummary();
    return {
      cancelCount: bucket.cancelCount,
      cancelTotal: bucket.cancelTotal,
      returnCount: bucket.returnCount,
      returnTotal: bucket.returnTotal,
      discountCount: bucket.discountCount,
      discountTotal: bucket.discountTotal,
      priceEditCount: bucket.priceEditCount,
      priceEditTotal: bucket.priceEditTotal,
      negativeStockCount: bucket.negativeStockCount,
      negativeStockTotal: bucket.negativeStockTotal,
    };
  }

  consumeShiftSummary(tenantId: string, userId: number, shiftId: number): OwnerAlertShiftVelocitySummary {
    const summary = this.peekShiftSummary(tenantId, userId, shiftId);
    const { mapKey } = this.buildKey(tenantId, userId, shiftId);
    this.buckets.delete(mapKey);
    return summary;
  }

  clearAll(): void {
    this.buckets.clear();
  }
}
