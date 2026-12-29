type MoneyDigits = 0 | 2 | 3;

function roundMoney(value: number, digits: MoneyDigits = 2): number {
  const factor = 10 ** digits;
  return Math.round((Number(value || 0) + Number.EPSILON) * factor) / factor;
}

export interface ShortageCashEquationInput {
  cashSales: number;
  cashCollections: number;
  cashReturns: number;
  tripExpenses: number;
  tripCashCollectedCounter: number;
  countedCash: number;
  transferSales: number;
  transferCollections: number;
  pendingTransferReviewTotal: number;
  confirmedTransferReviewTotal: number;
  creditSales: number;
  totalReturns: number;
  lateDiscountsCash?: number;
}

export interface ShortageCashEquation {
  cashLeg: {
    cashSales: number;
    cashCollections: number;
    cashReturns: number;
    tripExpenses: number;
    lateDiscountsCash: number;
    expectedCashFromDocs: number;
    expectedCashFromTripCounter: number;
    countedCash: number;
    shortageAmount: number;
    overageAmount: number;
  };
  nonCashLeg: {
    transferSales: number;
    transferCollections: number;
    totalTransfers: number;
    pendingTransferReviewTotal: number;
    confirmedTransferReviewTotal: number;
    creditSales: number;
    totalReturns: number;
  };
}

export function buildShortageCashEquation(
  input: ShortageCashEquationInput,
  digits: MoneyDigits = 2,
): ShortageCashEquation {
  const r = (v: unknown) => roundMoney(Number(v || 0), digits);
  const cashSales = r(input.cashSales);
  const cashCollections = r(input.cashCollections);
  const cashReturns = r(input.cashReturns);
  const tripExpenses = r(input.tripExpenses);
  const lateDiscountsCash = r(input.lateDiscountsCash || 0);
  const expectedCashFromDocs = r(cashSales + cashCollections - cashReturns - tripExpenses - lateDiscountsCash);
  const expectedCashFromTripCounter = r(Number(input.tripCashCollectedCounter || 0) - tripExpenses);
  const countedCash = r(input.countedCash);
  const basisExpected = expectedCashFromTripCounter > 0 ? expectedCashFromTripCounter : expectedCashFromDocs;
  const shortageAmount = r(Math.max(0, Math.max(basisExpected, 0) - countedCash));
  const overageAmount = r(Math.max(0, countedCash - Math.max(basisExpected, 0)));

  const transferSales = r(input.transferSales);
  const transferCollections = r(input.transferCollections);
  const totalTransfers = r(transferSales + transferCollections);

  return {
    cashLeg: {
      cashSales,
      cashCollections,
      cashReturns,
      tripExpenses,
      lateDiscountsCash,
      expectedCashFromDocs,
      expectedCashFromTripCounter,
      countedCash,
      shortageAmount,
      overageAmount,
    },
    nonCashLeg: {
      transferSales,
      transferCollections,
      totalTransfers,
      pendingTransferReviewTotal: r(input.pendingTransferReviewTotal),
      confirmedTransferReviewTotal: r(input.confirmedTransferReviewTotal),
      creditSales: r(input.creditSales),
      totalReturns: r(input.totalReturns),
    },
  };
}

export interface ShortageGovernanceFlag {
  code: string;
  severity: 'info' | 'warning' | 'high';
  titleAr: string;
  titleEn: string;
  detailsAr: string;
  detailsEn: string;
}

export function buildShortageGovernanceFlags(input: {
  status: string;
  amount: number;
  tripSettledById: number | null;
  itemSettledById: number | null;
  tripNotes?: string | null;
  itemNotes?: string | null;
  waiverEvidenceUrl?: string | null;
  hasAnyTransferResolution: boolean;
  pendingTransferReviewTotal: number;
  hasTripSettlementJournal: boolean;
  hasWaiverJournal: boolean;
  isWaiverReversed: boolean;
  waiverReasonMinLength?: number;
}): ShortageGovernanceFlag[] {
  const flags: ShortageGovernanceFlag[] = [];
  const sameActor =
    Boolean(input.tripSettledById && input.itemSettledById) &&
    Number(input.tripSettledById) === Number(input.itemSettledById);

  if (input.status === 'waived' && sameActor) {
    flags.push({
      code: 'SOLO_SETTLER_AND_WAIVER',
      severity: 'high',
      titleAr: 'نفس المستخدم سوّى الرحلة واعتمد الإعفاء',
      titleEn: 'Same user settled the trip and approved the waiver',
      detailsAr: 'تمت تصفية الرحلة واعتماد إعفاء العجز بنفس الحساب (اعتماد منفرد) — يُعرض كواقعة رقابية للمراجعة فقط.',
      detailsEn: 'Trip settlement and waiver approval were executed by the same user account.',
    });
  }

  if (
    String(input.tripNotes || '').includes('shared_manager_pin') ||
    String(input.tripNotes || '').includes('برمز المدير المشترك')
  ) {
    flags.push({
      code: 'SHARED_PIN_SETTLEMENT',
      severity: 'warning',
      titleAr: 'تصفية الرحلة تمت برمز المدير المشترك',
      titleEn: 'Trip settled via shared manager PIN',
      detailsAr: 'لا يوجد معرف مشرف فردي مسجّل على تصفية هذه الرحلة (استُخدم رمز المدير المشترك).',
      detailsEn: 'No individual supervisor user ID was recorded on this trip settlement.',
    });
  }

  if (input.status === 'waived' && !input.waiverEvidenceUrl && !input.hasAnyTransferResolution) {
    flags.push({
      code: 'NO_EVIDENCE_ATTACHED',
      severity: 'warning',
      titleAr: 'لا يوجد دليل أو إثبات تحويل مرفق بالإعفاء',
      titleEn: 'No evidence or transfer proof attached to waiver',
      detailsAr:
        'الإعفاء مسجّل كخسارة دفترياً فقط بدون مرفق إثبات تحويل. لو ثبت وصول تحويل فعلي استخدم مسار تصحيح التحويل.',
      detailsEn: 'Waiver is currently recorded as a book loss with no transfer proof attached.',
    });
  }

  if (input.status === 'waived') {
    const cleanReason = String(input.itemNotes || '')
      .split('—')[0]
      .trim();
    const minLen = input.waiverReasonMinLength ?? 8;
    if (cleanReason.length < minLen) {
      flags.push({
        code: 'SHORT_WAIVER_REASON',
        severity: 'warning',
        titleAr: 'سبب الإعفاء المسجل مختصر جداً',
        titleEn: 'Recorded waiver reason is very brief',
        detailsAr: `النص المسجل للإعفاء («${cleanReason || 'فارغ'}») لا يوضح تفاصيل كافية للمراجعة.`,
        detailsEn: `Recorded waiver explanation ("${cleanReason || 'empty'}") is brief for audit review.`,
      });
    }
  }

  if (Number(input.pendingTransferReviewTotal || 0) > 0) {
    flags.push({
      code: 'PENDING_TRANSFER_REVIEWS',
      severity: 'info',
      titleAr: 'توجد تحويلات غير مراجَعة على نفس الرحلة',
      titleEn: 'Unreviewed transfers exist on the same trip',
      detailsAr: `يوجد مبلغ ${input.pendingTransferReviewTotal} تحويلات إلكترونية مسجلة على الرحلة ما زالت تحت المراجعة.`,
      detailsEn: `Electronic transfers totaling ${input.pendingTransferReviewTotal} on this trip are still pending review.`,
    });
  }

  if (!input.hasTripSettlementJournal) {
    flags.push({
      code: 'HISTORICAL_NO_TRIP_JOURNAL',
      severity: 'info',
      titleAr: 'بند تاريخي بدون قيد تصفية رحلة مرتبط',
      titleEn: 'Historical item without a linked trip settlement journal',
      detailsAr:
        'لم يتم العثور على قيد تصفية رحلة مرحّل مرتبط مباشرة بهذا البند — قد يكون بنداً تاريخياً سابقاً للربط المحاسبي.',
      detailsEn: 'No posted trip settlement journal was found linked directly to this item.',
    });
  }

  if (input.isWaiverReversed) {
    flags.push({
      code: 'WAIVER_REVERSED_AND_CORRECTED',
      severity: 'info',
      titleAr: 'تم عكس الإعفاء وتصحيح العجز بمسار رسمي',
      titleEn: 'Waiver was reversed and corrected formally',
      detailsAr: 'القيد القديم محفوظ في السجل التاريخي بالكامل وتم عكس أثره المحاسبي بقيد تصحيح جديد.',
      detailsEn:
        'Original entries remain preserved and their financial effect has been reversed via a correction entry.',
    });
  }

  return flags;
}
