import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../../common/errors/app-error';
import { isDesktopRuntimeMode } from '../../../config/app-mode';
import { deriveInstallSecret } from './install-secret';

/**
 * المصدر الوحيد للحقيقة لرموز بوابات الأطراف الخارجية (موظف / مندوب / بصمة موبايل).
 *
 * هذه البوابات لا تمر على `SessionAuthGuard` ولا على جدول `sessions`، فهي تعتمد
 * كلياً على توقيع HMAC. أي التفاف على هذا الملف (سر افتراضي مكتوب في الكود، أو
 * مقارنة توقيع بـ`!==`) يعيد فتح ثغرة انتحال هوية عابرة للمستأجرين.
 *
 * قاعدتان مفروضتان هنا:
 *  1. **فشل آمن (Fail-Closed):** لا يوجد سر افتراضي إطلاقاً في أي وضع. في
 *     وضع السحابة غياب `SESSION_SECRET` يرفض إصدار/قبول أي رمز بدل أن يوقّع
 *     بمفتاح معروف للجميع. وفي الديسكتوب/الأوفلاين السر سر تثبيت عشوائي
 *     يُولَّد عند أول تشغيل ويُحفَظ محلياً (`install-secret.ts`) — والسر
 *     الثابت الذي كان مكتوباً في الكود (`zs-desktop-offline-...`) حُذف،
 *     والرموز الموقَّعة به مرفوضة بلا توافق خلفي لأنه سر عام.
 *  2. **مقارنة ثابتة الزمن:** `timingSafeEqual` لا `!==`.
 */

const MIN_SECRET_LENGTH = 16;

function isDesktopMode(): boolean {
  return isDesktopRuntimeMode(process.env.APP_MODE);
}

/**
 * يعيد سر توقيع رموز البوابات، أو يرمي استثناءً في وضع السحابة إن لم يُضبط.
 */
export function resolvePortalTokenSecret(): string {
  const configured = String(process.env.SESSION_SECRET || process.env.SESSION_CSRF_SECRET || '').trim();
  if (configured.length >= MIN_SECRET_LENGTH) {
    return configured;
  }

  if (isDesktopMode()) {
    return deriveInstallSecret('portal-token');
  }

  throw new AppError(
    'إعداد الأمان غير مكتمل على الخادم (SESSION_SECRET غير مضبوط). تم إيقاف بوابات الموظفين والمندوبين حتى يتم ضبطه.',
    'PORTAL_TOKEN_SECRET_MISSING',
    500,
  );
}

export type PortalTokenErrorSpec = {
  /** لا يوجد رأس Authorization إطلاقاً */
  missing: { message: string; code: string };
  /** الرمز مشوّه (ليس جزأين، أو JSON غير صالح) */
  invalid: { message: string; code: string };
  /** التوقيع لا يطابق */
  signature: { message: string; code: string };
  /** انتهت الصلاحية */
  expired: { message: string; code: string };
};

function fail(spec: { message: string; code: string }): never {
  throw new AppError(spec.message, spec.code, 401);
}

function safeEquals(expected: string, provided: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(String(provided || ''), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * يوقّع حمولة رمز بوابة. `iat`/`exp` تُضافان هنا حصراً حتى لا يختلف عمر الرمز بين بوابة وأخرى.
 */
export function signPortalToken(payload: Record<string, unknown>, ttlMs: number, kind: string): string {
  const secret = resolvePortalTokenSecret();
  const now = Date.now();
  // Prompt 3 [C25]: kind/audience are stamped here, never trusted
  // from the caller payload, so a token minted for one portal can
  // never be replayed against another (employee vs mobile-attendance
  // payloads are otherwise identical in shape).
  const body = { ...payload, kind, aud: kind, iat: now, exp: now + ttlMs };
  const encoded = Buffer.from(JSON.stringify(body)).toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

/**
 * يتحقق من رمز بوابة ويعيد حمولته. يقبل `Bearer <token>` أو الرمز الخام.
 */
export function verifyPortalToken<T extends Record<string, unknown>>(
  rawToken: string | undefined,
  errors: PortalTokenErrorSpec,
  expectedKind: string,
): T {
  const raw = String(rawToken || '').trim();
  if (!raw) fail(errors.missing);

  const token = raw.toLowerCase().startsWith('bearer ') ? raw.slice(7).trim() : raw;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) fail(errors.invalid);

  const [encoded, signature] = parts;
  const secret = resolvePortalTokenSecret();
  const expected = createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!safeEquals(expected, signature)) fail(errors.signature);

  let payload: T;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T;
  } catch {
    fail(errors.invalid);
  }

  if (!payload || typeof payload !== 'object') fail(errors.invalid);

  // Prompt 3 [C25]: a token without a valid exp never expires —
  // reject it instead of accepting it forever. Kind/audience must
  // match the portal being entered; pre-kind tokens are refused and
  // their holders simply sign in again.
  const exp = Number((payload as Record<string, unknown>).exp || 0);
  if (!Number.isFinite(exp) || exp <= 0) fail(errors.invalid);
  if (Date.now() > exp) fail(errors.expired);
  const record = payload as Record<string, unknown>;
  if (record.kind !== expectedKind || record.aud !== expectedKind) fail(errors.invalid);

  return payload;
}

/** Portal token kinds/audiences — one per portal, enforced in the utility. */
export const PORTAL_TOKEN_KINDS = {
  driver: 'driver-portal',
  employee: 'employee-portal',
  mobileAttendance: 'mobile-attendance',
  maritimeCustomer: 'maritime-customer-portal',
  mfaChallenge: 'mfa-challenge',
} as const;

/** عمر رمز البوابة الموحّد (30 يوماً) — كان مكرراً في ثلاث خدمات. */
export const PORTAL_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * M14 (INV-DRIVER-TOKEN-PIN-INVALIDATION): اسم حقل نسخة رمز الدخول (PIN)
 * داخل حمولة رمز البوابة. رمز المندوب بلا حالة، فبدون نسخة يبقى رمز
 * صادر قبل تغيير الـPIN صالحاً حتى انتهاء عمره (30 يوماً). كل تغيير
 * PIN يرفع النسخة المخزنة لدى المندوب، والرمز يحمل النسخة التي صدر
 * تحتها؛ والتحقق يرفض أي رمز نسخته أقدم من المخزنة.
 */
export const PORTAL_TOKEN_PIN_VERSION_CLAIM = 'pinVer';

/**
 * يقرأ نسخة الـPIN من حمولة رمز بوابة مفكوكة. الرموز الصادرة قبل M14
 * لا تحمل الحقل إطلاقاً فتُقرأ نسخة 0 — أي أن أول تغيير PIN بعد هذا
 * الإصلاح يُبطلها أيضاً (انظر قرار الرموز القديمة في تقرير M14).
 */
export function portalTokenPinVersion(payload: Record<string, unknown>): number {
  const raw = Number((payload as Record<string, unknown>)?.[PORTAL_TOKEN_PIN_VERSION_CLAIM] ?? 0);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}
