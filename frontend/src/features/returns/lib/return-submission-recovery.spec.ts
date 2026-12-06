import { describe, expect, it } from 'vitest';
import {
  mayReleaseReturnIdempotencyKey,
  resolveReturnSubmissionError,
  wasReturnCommitted,
} from './return-submission-recovery';
import { createEmptyReturnForm } from './returns-workspace.helpers';
import { getFriendlyApiErrorMessage } from '@/lib/api-error-message';
describe('financial return idempotency', () => {
  it('treats a recorded return document as committed despite a lost HTTP response', () => {
    expect(wasReturnCommitted('processing', '42')).toBe(true);
    expect(wasReturnCommitted('committed')).toBe(true);
  });
  it('retains the same operation on timeout, processing or uncertain recovery', () => {
    expect(mayReleaseReturnIdempotencyKey(0, 'not_found')).toBe(false);
    expect(mayReleaseReturnIdempotencyKey(409, 'processing')).toBe(false);
    expect(mayReleaseReturnIdempotencyKey(422, 'recovery_required')).toBe(false);
    expect(mayReleaseReturnIdempotencyKey(502, 'unknown')).toBe(false);
  });
  it('releases only after confirmed failure or definite rejected request', () => {
    expect(mayReleaseReturnIdempotencyKey(400, 'failed')).toBe(true);
    expect(mayReleaseReturnIdempotencyKey(400, 'not_found')).toBe(true);
  });
  it('retains purchase return mode after form reset', () => {
    expect(createEmptyReturnForm('purchase').type).toBe('purchase');
    expect(createEmptyReturnForm().type).toBe('sale');
  });
  /* Live e2dda1c A24: POST /api/returns reached ReturnsWorkspace
   * as a generic ApiError, then the operations-status check proved
   * the attempt failed and returned the stored refusal under
   * `response`. The release/rethrow branch must throw that specific
   * refusal to ReturnsCreateModal/MutationFeedback, not discard it
   * and rethrow only the generic POST error. */
  it('rethrows the stored refusal from a failed operation status over a generic POST error', () => {
    const genericPostError = Object.assign(new Error('تعذر تنفيذ العملية المطلوبة.'), {
      status: 400,
      code: 'HTTP_ERROR',
      details: { statusCode: 400, message: 'تعذر تنفيذ العملية المطلوبة.', code: 'HTTP_ERROR' },
    });
    const operation = {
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

    const resolved = resolveReturnSubmissionError(genericPostError, operation);

    expect(resolved).toMatchObject({ status: 400, code: 'RETURN_CASH_REFUND_AFTER_SETTLEMENT' });
    expect(getFriendlyApiErrorMessage(resolved, 'تعذر تنفيذ العملية المطلوبة.')).toBe(
      'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب. (RETURN_CASH_REFUND_AFTER_SETTLEMENT)',
    );
  });
});
