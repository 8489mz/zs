import { AppError } from '../../../common/errors/app-error';
import { AUDIT_EVENT_CODES } from '../../../core/audit/audit.service';
import { IdempotencyService } from '../../../core/idempotency/idempotency.service';
import { DeliveryRepsService } from '../delivery-reps.service';
import { VanSalesService } from '../van-sales.service';

export class VanSalesDriverTripsSettleSlice {
  constructor(
    private readonly vanSalesService: VanSalesService,
    private readonly deliveryRepsService: DeliveryRepsService,
    private readonly verifyDriver: (authHeader: string) => Promise<{
      repId: number;
      tenantId: string;
      accountId: string;
      name: string;
      phone: string;
    }>,
    private readonly idempotencyService?: IdempotencyService,
  ) {}

  async getActiveTrip(authHeader: string) {
    const driver = await this.verifyDriver(authHeader);
    return this.vanSalesService.getActiveTrip(driver.repId, driver.tenantId, driver.accountId);
  }

  async getReceiptSettings(authHeader: string) {
    const driver = await this.verifyDriver(authHeader);
    const receiptSettings = await this.vanSalesService.getReceiptSettings(driver.tenantId);
    return { ok: true, receiptSettings };
  }

  // INV-VAN-DAILY-SPLIT-SETTLEMENT: per-day cash due for one trip —
  // the settle tab's per-day inputs read this; the server settles
  // from the same buckets, so the two can never disagree.
  async getTripDueByDay(authHeader: string, id: number) {
    const driver = await this.verifyDriver(authHeader);
    return this.vanSalesService.getTripDueByDay(driver.repId, driver.tenantId, id);
  }

  async openTrip(
    authHeader: string,
    body: {
      sourceWarehouseId?: number;
      items?: { productId: number; qty: number }[];
      notes?: string;
      startOdometer?: number;
      vehicleId?: number;
      deviceTime?: string;
    },
  ) {
    const driver = await this.verifyDriver(authHeader);
    if (body?.items && Array.isArray(body.items) && body.items.length > 0) {
      await this.vanSalesService.recordSuspicionEvent({
        tenantId: driver.tenantId,
        accountId: driver.accountId,
        repId: driver.repId,
        eventCode: AUDIT_EVENT_CODES.VAN_SUSPICION_UNAUTHORIZED_LOAD_OR_SETTLE,
        wasBlocked: true,
        severity: 'critical',
        titleAr: 'محاولة سحب بضاعة مباشرة من المستودع بدون إذن صرف معتمد',
        detailsAr: `حاول المندوب فتح رحلة وتحميل (${body.items.length}) أصناف مباشرة من المستودع بدون اعتماد أمين المستودع أو المشرف.`,
        metadata: {
          itemsCount: body.items.length,
          sourceWarehouseId: body.sourceWarehouseId,
        },
      });
      throw new AppError(
        'سحب البضاعة المباشر من المستودع غير مسموح للمندوب؛ يرجى رفع طلب تحميل (إذن صرف) لاعتماده من أمين المستودع أو المشرف',
        'DIRECT_WAREHOUSE_LOAD_FORBIDDEN',
        403,
      );
    }
    return this.vanSalesService.openTripAndLoad(driver.repId, driver.tenantId, driver.accountId, {
      ...body,
      items: [],
    });
  }

  async settleTrip(
    authHeader: string,
    body: {
      tripId: number;
      countedCash: number;
      // INV-VAN-DAILY-SPLIT-SETTLEMENT: per-day counted cash.
      perDayCash?: { businessDay: string; countedCash: number }[];
      endOdometer?: number;
      unloadRemainingToWarehouse: boolean;
      countedStock?: { productId: number; countedQty: number }[];
      // INV-VAN-REP-SELF-SETTLE-NO-PIN: a driver-supplied value here
      // is IGNORED — the rep never decides whether his own shortage is
      // charged or waived. The field stays in the type so older phone
      // builds keep sending it without a 400; the service treats the
      // shortage as pending until a supervisor decides.
      chargeStockVarianceToRep?: boolean;
      // The rep's own declaration to keep remaining stock in the van
      // overnight (no supervisor approval anymore — control is the
      // admin's post-close review). Merely not unloading is NOT
      // approval.
      nightStockApproved?: boolean;
      deferStockCount?: boolean;
      activeVisitCustomerId?: number;
      // Required by SettleTripDriverDto: the stable per-attempt id
      // the rep UI mints; it is the idempotency key below.
      clientTxId: string;
      notes?: string;
      // Accepted for older phone builds and ignored — no PIN is read
      // or verified on the driver settle path anymore.
      supervisorPin?: string;
      supervisorOverridePin?: string;
    },
    idempotencyKey?: string,
  ) {
    // INV-PORTAL-TENANT-STATUS-ENFORCED: finish-and-settle only. A
    // suspended tenant's driver may settle his already-open trip; the
    // settle service enforces open-trip + rep ownership. New trips and
    // sales stay blocked by the strict verifier elsewhere.
    const driver = await this.deliveryRepsService.verifyDriverTokenForSettlement(authHeader);
    await this.deliveryRepsService.assertDriverPinChanged(driver);
    // INV-VAN-REP-SELF-SETTLE-NO-PIN (user order 2026-12-03): the rep
    // settles his own trip alone, without a supervisor PIN. No PIN is
    // read or verified here — a PIN sent by an older phone build is
    // ignored — and no supervisor authContext is built, so the
    // service's maker-checker check does not run on this path (it
    // only runs when an authContext is passed). Control is the
    // admin's post-close review. The shortage charge/waive decision
    // stays supervisor-only: chargeStockVarianceDecidedBySupervisor
    // stays false below, so a shortage stays pending until a
    // supervisor settles or waives it. Night stock is the rep's own
    // declaration now: he ticks the retention box and the engine
    // records it with no approving supervisor; without the tick the
    // engine still refuses unapproved overnight retention
    // (NIGHT_STOCK_UNAPPROVED).
    const supervisorId: null = null;
    const supervisorApprovalMethod = 'unrecorded' as const;
    const nightStockApproved = Boolean(body.nightStockApproved);

    const run = () =>
      this.vanSalesService.settleTrip(driver.repId, driver.tenantId, driver.accountId, {
        tripId: body.tripId,
        countedCash: body.countedCash,
        perDayCash: body.perDayCash,
        unloadRemainingToWarehouse: body.unloadRemainingToWarehouse,
        countedStock: body.countedStock,
        chargeStockVarianceDecidedBySupervisor: false,
        // M18: no supervisor approval exists on this path — the
        // method is 'unrecorded' and supervisorId is null, never a
        // fabricated supervisor 0.
        supervisorApprovalMethod,
        supervisorId,
        nightStockApproved,
        deferStockCount: Boolean(body.deferStockCount),
        nightStockNotes: nightStockApproved
          ? 'تم الإبقاء على البضاعة في سيارة التوزيع لليوم التالي بإقرار المندوب (تُراجَع بعد الإغلاق)'
          : undefined,
        endOdometer: body.endOdometer,
        activeVisitCustomerId: body.activeVisitCustomerId,
        notes: body.notes,
      });

    // The body's clientTxId is the idempotency key (the header is
    // the same stable key from the rep UI; a header-only older build
    // is refused by the DTO before it gets here). Resending the
    // same clientTxId returns the stored settlement instead of
    // settling twice.
    const effectiveKey = body.clientTxId || idempotencyKey;
    if (effectiveKey && this.idempotencyService) {
      return this.idempotencyService.executeIdempotent(
        {
          tenantId: driver.tenantId,
          accountId: driver.accountId,
          idempotencyKey: effectiveKey,
          operationType: 'POST:/api/driver-portal/van-sales/trips/settle',
          payload: { ...body, repId: driver.repId },
        },
        run,
      );
    }
    return run();
  }

  async resolveDeferredStockCount(
    authHeader: string,
    body: {
      countedStock: { productId: number; countedQty: number }[];
      returnMode: 'keep' | 'return_all' | 'return_part';
      returnStock?: { productId: number; qty: number }[];
    },
  ) {
    const driver = await this.verifyDriver(authHeader);
    return this.vanSalesService.resolveDeferredStockCount(driver.repId, driver.tenantId, driver.accountId, body);
  }

  async submitTripSettlement(
    authHeader: string,
    body: {
      tripId: number;
      countedCash: number;
      // INV-VAN-DAILY-SPLIT-SETTLEMENT: per-day counted cash.
      perDayCash?: { businessDay: string; countedCash: number }[];
      endOdometer?: number;
      unloadRemainingToWarehouse: boolean;
      clientTxId: string;
      notes?: string;
    },
    idempotencyKey?: string,
  ) {
    // INV-PORTAL-TENANT-STATUS-ENFORCED: finish-and-settle only (see
    // settleTrip above).
    const driver = await this.deliveryRepsService.verifyDriverTokenForSettlement(authHeader);
    await this.deliveryRepsService.assertDriverPinChanged(driver);
    const run = () => this.vanSalesService.submitTripSettlement(driver.repId, driver.tenantId, driver.accountId, body);
    const effectiveKey = body.clientTxId || idempotencyKey;
    if (effectiveKey && this.idempotencyService) {
      return this.idempotencyService.executeIdempotent(
        {
          tenantId: driver.tenantId,
          accountId: driver.accountId,
          idempotencyKey: effectiveKey,
          operationType: 'POST:/api/driver-portal/van-sales/trips/submit-settlement',
          payload: { ...body, repId: driver.repId },
        },
        run,
      );
    }
    return run();
  }
}
