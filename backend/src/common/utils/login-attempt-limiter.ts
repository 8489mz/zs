import { AppError } from '../errors/app-error';

interface AttemptRecord {
  count: number;
  firstAttemptAt: number;
  lockedUntil: number | null;
}

/**
 * M14: الصيغة القانونية الوحيدة لرقم هاتف داخل مفتاح محدِّد المحاولات —
 * نفس التطبيع الذي تستخدمه مطابقة الهاتف في تسجيل دخول المندوب
 * (تجريد غير الأرقام، ثم إسقاط رمز الدولة ‎+20‎ أو الصفر البادئ).
 * بدونه يحصل الرقم نفسه بثلاث صيغ (+20 / 0 / خام) على ثلاث دلاء
 * منفصلة من 5 محاولات لكل منها. الدالة مشتركة هنا حتى يستحيل أن
 * ينحرف المفتاح عن المطابقة مستقبلاً: كلاهما يستدعيها.
 */
export function normalizePhoneForRateLimit(rawPhone: string): string {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.startsWith('20')) return digits.slice(2);
  if (digits.startsWith('0')) return digits.slice(1);
  return digits;
}

/**
 * Invariant: every spelling that the login matches must land in one bucket,
 * so limiter keys are built from the normalized identifier and company scope,
 * never from the raw request text.
 */
function normalizeCompanyScope(companyScope?: string | null): string {
  return String(companyScope || '')
    .trim()
    .toLowerCase();
}

export function buildPhoneLoginLimiterKey(portal: string, rawPhone: string, companyScope?: string | null): string {
  const phone =
    normalizePhoneForRateLimit(rawPhone) ||
    String(rawPhone || '')
      .trim()
      .toLowerCase();
  return `${portal}:${phone}:${normalizeCompanyScope(companyScope)}`;
}

/** For logins whose identifier is a phone OR an employee number. */
export function buildIdentifierLoginLimiterKey(
  portal: string,
  rawIdentifier: string,
  companyScope?: string | null,
): string {
  const phone = normalizePhoneForRateLimit(rawIdentifier);
  const identifier =
    phone.length >= 8
      ? `phone-${phone}`
      : String(rawIdentifier || '')
          .trim()
          .toLowerCase();
  return `${portal}:${identifier}:${normalizeCompanyScope(companyScope)}`;
}

export function employeePortalLoginLimiterKey(rawIdentifier: string, companyScope?: string | null): string {
  return buildIdentifierLoginLimiterKey('employee-portal', rawIdentifier, companyScope);
}

/** Default ceiling on tracked keys; see the memory bound note below. */
export const LOGIN_ATTEMPT_LIMITER_DEFAULT_MAX_SIZE = 10_000;

/** How often (at most) an access triggers a sweep of expired records. */
const SWEEP_INTERVAL_MS = 60_000;

/**
 * Lightweight in-memory brute-force guard for mobile PIN-based logins
 * (employee portal, driver portal, mobile attendance punch) that do not
 * go through the main `SessionService` lockout path.
 *
 * In-memory only: resets on process restart and is not shared across
 * horizontally-scaled instances. Sufficient to defeat naive PIN brute-forcing
 * (4-digit space) without requiring a schema migration; a durable,
 * cross-instance lockout should live on the relevant table if this ever
 * needs to survive restarts/scale-out.
 *
 * Memory bound: keys are attacker-influenced (phone numbers, user ids),
 * so the map must not grow without limit — a flood of distinct keys
 * would otherwise pin one record per key forever, because expiry was
 * only ever checked for the key being accessed. Two bounds apply:
 * a periodic sweep (at most once a minute, driven by accesses so no
 * timer outlives the process or a spec) drops every expired record,
 * and `maxSize` caps the map — inserting past the cap sweeps first,
 * then evicts the oldest unlocked records (locked records go last, so
 * a key flood cannot flush an active lockout to reopen brute-forcing
 * unless the whole map is locked). `assertNotLocked` never inserts:
 * merely probing a fresh key must not allocate a record.
 */
export class LoginAttemptLimiter {
  private readonly store = new Map<string, AttemptRecord>();
  private lastSweepAt = 0;

  constructor(
    private readonly maxAttempts = 5,
    private readonly windowMs = 15 * 60 * 1000,
    private readonly lockoutMs = 15 * 60 * 1000,
    private readonly maxSize = LOGIN_ATTEMPT_LIMITER_DEFAULT_MAX_SIZE,
  ) {}

  /** Tracked keys right now (observability + specs). */
  get size(): number {
    return this.store.size;
  }

  private isExpired(record: AttemptRecord, now: number): boolean {
    if (record.lockedUntil) return record.lockedUntil <= now;
    return now - record.firstAttemptAt > this.windowMs;
  }

  /** Drop every expired record. Returns how many were removed. */
  sweepExpired(now: number = Date.now()): number {
    this.lastSweepAt = now;
    let removed = 0;
    for (const [key, record] of this.store) {
      if (this.isExpired(record, now)) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private maybeSweep(now: number): void {
    if (now - this.lastSweepAt >= SWEEP_INTERVAL_MS) this.sweepExpired(now);
  }

  /** Make room for one new key without ever exceeding `maxSize`. */
  private evictForInsert(now: number): void {
    if (this.store.size < this.maxSize) return;
    this.sweepExpired(now);
    if (this.store.size < this.maxSize) return;
    // Oldest unlocked first (Map order is insertion order); a locked
    // record is evicted only when nothing unlocked remains.
    for (const [key, record] of this.store) {
      if (this.store.size < this.maxSize) return;
      if (!record.lockedUntil || record.lockedUntil <= now) this.store.delete(key);
    }
    for (const key of this.store.keys()) {
      if (this.store.size < this.maxSize) return;
      this.store.delete(key);
    }
  }

  private recordFor(key: string, now: number): AttemptRecord {
    const existing = this.store.get(key);
    if (existing && !this.isExpired(existing, now)) return existing;
    if (!existing) this.evictForInsert(now);
    const fresh: AttemptRecord = { count: 0, firstAttemptAt: now, lockedUntil: null };
    this.store.set(key, fresh);
    return fresh;
  }

  /** Milliseconds left on this key's lockout, or 0 when not locked. Never inserts. */
  lockedRemainingMs(key: string): number {
    const now = Date.now();
    this.maybeSweep(now);
    const record = this.store.get(key);
    if (!record || !record.lockedUntil || record.lockedUntil <= now) return 0;
    return record.lockedUntil - now;
  }

  /** Failures recorded in the current window for this key. Never inserts. */
  failureCount(key: string): number {
    const now = Date.now();
    const record = this.store.get(key);
    if (!record || this.isExpired(record, now)) return 0;
    return record.count;
  }

  assertNotLocked(key: string): void {
    const remainingMs = this.lockedRemainingMs(key);
    if (remainingMs > 0) {
      const remainingMinutes = Math.ceil(remainingMs / 60000);
      throw new AppError(
        `تم إيقاف محاولات الدخول مؤقتاً لتجاوز الحد المسموح. أعد المحاولة خلال ${remainingMinutes} دقيقة.`,
        'LOGIN_RATE_LIMITED',
        429,
      );
    }
  }

  /** Record one failure; returns the failure count in the current window. */
  recordFailure(key: string): number {
    const now = Date.now();
    this.maybeSweep(now);
    const record = this.recordFor(key, now);
    record.count += 1;
    if (record.count >= this.maxAttempts) {
      record.lockedUntil = now + this.lockoutMs;
    }
    this.store.set(key, record);
    return record.count;
  }

  recordSuccess(key: string): void {
    this.store.delete(key);
  }
}
