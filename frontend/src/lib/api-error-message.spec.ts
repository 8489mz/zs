/*
 * INV-REST-KIOSK-OWN-CATALOG-TRUTH (T14-B): a Postgres 23502 on the
 * sale_items.modifiers column must name the field end to end. The
 * kiosk trial showed only the generic "يوجد حقل مطلوب لم يتم إدخاله."
 * because `modifiers` was missing from the named maps on both sides —
 * the UI masked a database error as a missing form field, which is
 * exactly what the specific-errors rule forbids.
 *
 * These cases drive the real getFriendlyApiErrorMessage over the real
 * API_FIELD_REQUIRED_MESSAGES map: a 23502 naming `modifiers` (by code
 * or by raw message) returns the field-named message, never the
 * generic fallback; an unnamed column still falls back generically.
 */

import { describe, expect, it, afterEach } from 'vitest';
import { getFriendlyApiErrorMessage } from './api-error-message';

const FIELD_MESSAGE = 'الإضافات مطلوبة.';
const GENERIC_MESSAGE = 'يوجد حقل مطلوب لم يتم إدخاله.';

afterEach(() => {
  document.documentElement.lang = '';
  document.documentElement.dir = 'rtl';
  window.localStorage.removeItem('i18nextLng');
});

describe('getFriendlyApiErrorMessage — modifiers 23502 names the field (T14-B)', () => {
  it('names the field for a DB_NOT_NULL_VIOLATION carrying the modifiers column', () => {
    const message = getFriendlyApiErrorMessage({
      response: {
        data: {
          code: 'DB_NOT_NULL_VIOLATION',
          message: FIELD_MESSAGE,
          details: { column: 'modifiers' },
        },
      },
    });
    expect(message).toBe(FIELD_MESSAGE);
  });

  it('names the field for a raw 23502 message naming the modifiers column', () => {
    const message = getFriendlyApiErrorMessage({
      response: {
        data: {
          code: '23502',
          message: 'null value in column "modifiers" of relation "sale_items" violates not-null constraint',
        },
      },
    });
    expect(message).toBe(FIELD_MESSAGE);
  });

  it('still falls back generically for a 23502 on an unnamed column', () => {
    const message = getFriendlyApiErrorMessage({
      response: {
        data: {
          code: '23502',
          message: 'null value in column "mystery_col" violates not-null constraint',
        },
      },
    });
    expect(message).toBe(GENERIC_MESSAGE);
  });

  it('translates the field-named message in English mode', () => {
    document.documentElement.lang = 'en';
    const message = getFriendlyApiErrorMessage({
      response: {
        data: {
          code: 'DB_NOT_NULL_VIOLATION',
          message: FIELD_MESSAGE,
          details: { column: 'modifiers' },
        },
      },
    });
    expect(message).toBe('Modifiers are required.');
  });
});

/*
 * INV-USER-GRANT-NAMES-PERMISSION: when the grant guard refuses a
 * save, the server message names the blocking permission in plain
 * Arabic. The static code map must never replace that specific
 * message with a sentence that does not say WHICH permission blocks
 * the save; the star/role codes carry no dynamic detail, so they map
 * statically instead of falling back to the generic 403 sentence.
 */
describe('getFriendlyApiErrorMessage — grant refusals name the permission', () => {
  const NAMED_MESSAGE =
    'لا يمكنك منح صلاحية «النسخ الاحتياطي والاسترداد» (canManageBackups) لأن حسابك لا يملكها. أزل علامة الصح عن هذه الصلاحية ثم أعد الحفظ.';

  it('prefers the server message naming the blocking permission over the static mapping', () => {
    const message = getFriendlyApiErrorMessage({
      response: {
        data: {
          code: 'GRANT_EXCEEDS_ACTOR_PERMISSIONS',
          message: NAMED_MESSAGE,
        },
      },
    });
    expect(message).toBe(NAMED_MESSAGE);
  });

  it('falls back to the specific static Arabic sentence when the server sends no detail', () => {
    const message = getFriendlyApiErrorMessage({
      response: {
        data: {
          code: 'GRANT_EXCEEDS_ACTOR_PERMISSIONS',
          message: 'You cannot grant a permission you do not hold',
        },
      },
    });
    expect(message).toBe('لا يمكنك منح صلاحية لا يملكها حسابك — أزل علامة الصح عن الصلاحية التي لا تملكها ثم أعد الحفظ.');
  });

  it('maps the star and role grant codes to specific Arabic sentences, never the generic 403', () => {
    expect(
      getFriendlyApiErrorMessage({
        response: { data: { code: 'GRANT_STAR_FORBIDDEN', message: 'Only the platform tenant may grant the all-permissions grant' } },
      }),
    ).toBe('لا يمكن منح صلاحية "الكل" إلا من حساب منصة المنشأة الرئيسية.');
    expect(
      getFriendlyApiErrorMessage({
        response: { data: { code: 'GRANT_ROLE_ABOVE_ACTOR', message: 'You cannot grant a role above your own' } },
      }),
    ).toBe('لا يمكنك منح دور أعلى من دور حسابك الحالي.');
  });
});

/*
 * INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL (Round 10 A24): a
 * by-design return refusal showed only the generic failure box
 * ("تعذر تنفيذ العملية المطلوبة.") with no reason, because none of
 * the three refusal codes was in the frontend code map. Each code
 * now resolves to its specific Arabic sentence with the code itself
 * appended, so the approve toast / creation box names the refusal
 * even when the server message is the generic fallback.
 */
describe('getFriendlyApiErrorMessage — by-design return refusals name the reason', () => {
  const GENERIC = 'تعذر تنفيذ العملية المطلوبة.';

  it('maps the settled-trip cash-refund refusal with its code', () => {
    expect(
      getFriendlyApiErrorMessage({
        response: { data: { code: 'RETURN_CASH_REFUND_AFTER_SETTLEMENT', message: GENERIC } },
      }),
    ).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
  });

  it('maps the closed-trip submit refusal with its code', () => {
    expect(
      getFriendlyApiErrorMessage({
        response: { data: { code: 'INVALID_TRIP', message: GENERIC } },
      }),
    ).toBe('رحلة التوزيع المحددة مغلقة أو غير صالحة. (INVALID_TRIP)');
  });

  it('maps the legacy-reconciliation refusal with its code', () => {
    expect(
      getFriendlyApiErrorMessage({
        response: { data: { code: 'RETURN_LEGACY_RECONCILIATION_REQUIRED', message: GENERIC } },
      }),
    ).toBe('مرتجع سابق يحتاج تسوية قبل إنشاء مرتجع جديد. (RETURN_LEGACY_RECONCILIATION_REQUIRED)');
  });

  /* Ordering follow-up: when the quantity check fires before the
   * settled-trip refusal can be reached, its raw English sentence
   * used to surface verbatim. The quantity codes are mapped to
   * Arabic too, so a genuine over-quantity attempt names the
   * remaining quantity instead of showing English. */
  it('maps a genuine over-quantity refusal to Arabic', () => {
    expect(
      getFriendlyApiErrorMessage({
        response: {
          data: {
            code: 'RETURN_QTY_EXCEEDED',
            message: 'Return quantity exceeds the remaining quantity on the invoice',
          },
        },
      }),
    ).toBe('الكمية المطلوب إرجاعها تتجاوز المتبقي من الفاتورة بعد المرتجعات السابقة.');
    expect(
      getFriendlyApiErrorMessage({
        response: { data: { code: 'RETURN_QTY_INVALID', message: 'Return quantity must be greater than zero' } },
      }),
    ).toBe('كمية المرتجع يجب أن تكون أكبر من صفر.');
  });

  /* Real supervisor shape (live 891ee459e): the global exception
   * filter wraps the mapper body under `error`, http.ts throws an
   * ApiError whose message fell back to the generic sentence, and
   * the raw filter payload rides in `details`. The refusal reason
   * + code must still surface from that nested payload — the
   * axios-style shape above is not what the returns UI receives. */
  it('surfaces the refusal from the real filter payload nested in ApiError details', () => {
    const filterPayload = {
      statusCode: 400,
      error: {
        message:
          'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب',
        code: 'RETURN_CASH_REFUND_AFTER_SETTLEMENT',
        details: null,
      },
      timestamp: '2026-12-06T00:00:00.000Z',
      path: '/api/returns',
      requestId: null,
    };
    expect(getFriendlyApiErrorMessage(filterPayload, GENERIC)).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
    const apiError = Object.assign(new Error(GENERIC), { status: 400, details: filterPayload });
    expect(getFriendlyApiErrorMessage(apiError, GENERIC)).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
  });

  /* Live bafc4d22 follow-up: the box still showed only the generic
   * sentence. Every resolver the returns UI uses funnels here, so
   * the reason + code must surface from ANY nesting the filter /
   * idempotency replay can produce — including a generic outer
   * message/code with the specific pair one level deeper — and a
   * generic message at any level must never shadow it. */
  it('surfaces the refusal from a deeper nested payload behind generic outer layers', () => {
    const deepPayload = {
      statusCode: 400,
      message: GENERIC,
      code: 'HTTP_ERROR',
      error: {
        message: GENERIC,
        code: 'HTTP_ERROR',
        details: {
          message:
            'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب',
          code: 'RETURN_CASH_REFUND_AFTER_SETTLEMENT',
        },
      },
      path: '/api/returns',
    };
    expect(getFriendlyApiErrorMessage(deepPayload, GENERIC)).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
    const apiError = Object.assign(new Error(GENERIC), { status: 400, code: 'HTTP_ERROR', details: deepPayload });
    expect(getFriendlyApiErrorMessage(apiError, GENERIC)).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
    const axiosShape = { response: { data: deepPayload } };
    expect(getFriendlyApiErrorMessage(axiosShape, GENERIC)).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
  });

  /* Live e2dda1c follow-up: ReturnsWorkspace checks the operation
   * status after POST /api/returns fails. The status endpoint's
   * exact payload nests the stored refusal under `response` (not
   * axios-style `response.data`), with the stored error code beside
   * it. That payload must name the refusal even when the original
   * POST ApiError reached the workspace as only the generic
   * sentence — otherwise the release/rethrow branch discards the
   * one specific reason the status check just returned. */
  it('surfaces the refusal from the operations-status response payload', () => {
    const operationStatus = {
      status: 'failed',
      operationType: 'POST:/api/returns',
      documentId: null,
      errorCode: 'RETURN_CASH_REFUND_AFTER_SETTLEMENT',
      response: {
        message:
          'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب',
        code: 'RETURN_CASH_REFUND_AFTER_SETTLEMENT',
      },
    };
    expect(getFriendlyApiErrorMessage(operationStatus, GENERIC)).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
    const apiError = Object.assign(new Error(GENERIC), {
      status: 400,
      code: 'HTTP_ERROR',
      details: operationStatus,
    });
    expect(getFriendlyApiErrorMessage(apiError, GENERIC)).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
  });

  /* INV-DB-ERROR-NAMES-FIELD: production strips details.column, so the
   * sentence written by the server is the only place the field is
   * named — it must reach the screen as is. */
  it.each([
    ['DB_NOT_NULL_VIOLATION', 'حقل مطلوب لم يتم إدخاله: «العنوان» (address).'],
    [
      'DB_INVALID_TEXT_REPRESENTATION',
      'قيمة غير صحيحة في حقل «معرّف حساب المنشأة» (account_id). راجع القيمة ثم أعد المحاولة.',
    ],
    [
      'DB_CHECK_VIOLATION',
      'قيمة غير صحيحة في حقل «الكمية» (qty) — القيد (sale_items_qty_check). راجع القيمة ثم أعد المحاولة.',
    ],
  ])('keeps the field the server named (%s)', (code, message) => {
    const error = Object.assign(new Error(message), { status: 400, code, details: { message, code } });
    expect(getFriendlyApiErrorMessage(error, GENERIC)).toContain(message);
  });
});

/*
 * INV-LOGIN-FAILURE-REASON-VISIBLE (2026-12-26, client second
 * computer): login on a second computer showed only the generic
 * "غير مصرح لك بالوصول. يرجى تسجيل الدخول مجدداً." — the backend
 * error mapper stamps every codeless 401 with code UNAUTHORIZED
 * (and every codeless 403 with FORBIDDEN), and the static code map
 * replaced the specific Arabic reason the server sent (wrong
 * password, account locked for N minutes, tenant suspended, phone
 * linked to several accounts) with that generic sentence, so
 * neither the client nor the owner could tell why login failed.
 * There is no device/session limit in the login path; the reason
 * itself must reach the screen. A specific Arabic server message
 * wins over the generic UNAUTHORIZED/FORBIDDEN mapping; the
 * generic sentence stays only when the server sent nothing more
 * specific.
 */
describe('getFriendlyApiErrorMessage — generic 401/403 codes keep the specific reason', () => {
  it('shows wrong-credentials instead of the generic unauthorized sentence', () => {
    const message = getFriendlyApiErrorMessage({
      response: { data: { code: 'UNAUTHORIZED', message: 'اسم المستخدم أو كلمة المرور غير صحيحين.' } },
    });
    expect(message).toBe('اسم المستخدم أو كلمة المرور غير صحيحين.');
  });

  it('shows the lockout minutes instead of the generic unauthorized sentence', () => {
    const locked = 'تم قفل هذا الحساب مؤقتاً بسبب تكرار المحاولات الخاطئة. يرجى المحاولة بعد 12 دقيقة.';
    const message = getFriendlyApiErrorMessage({
      response: { data: { code: 'UNAUTHORIZED', message: locked } },
    });
    expect(message).toBe(locked);
  });

  it('shows the suspended-tenant reason instead of the generic unauthorized sentence', () => {
    const message = getFriendlyApiErrorMessage({
      response: { data: { code: 'UNAUTHORIZED', message: 'تم إيقاف هذه النسخة. تواصل مع الدعم لتفعيلها.' } },
    });
    expect(message).toBe('تم إيقاف هذه النسخة. تواصل مع الدعم لتفعيلها.');
  });

  it('shows the specific 403 reason instead of the generic forbidden sentence', () => {
    const reason = 'غير مصرح لك بالاطلاع على بيانات رحلة مندوب آخر';
    const message = getFriendlyApiErrorMessage({
      response: { data: { code: 'FORBIDDEN', message: reason } },
    });
    expect(message).toBe(reason);
  });

  it('keeps the generic sentence when the server sent only the generic reason', () => {
    expect(
      getFriendlyApiErrorMessage({
        response: { data: { code: 'UNAUTHORIZED', message: 'غير مصرح لك بالوصول.' } },
      }),
    ).toBe('غير مصرح لك بالوصول. يرجى تسجيل الدخول مجدداً.');
    expect(
      getFriendlyApiErrorMessage({
        response: { data: { code: 'FORBIDDEN', message: 'غير مسموح بتنفيذ هذه العملية.' } },
      }),
    ).toBe('ليس لديك صلاحية لتنفيذ هذا الإجراء.');
  });
});
