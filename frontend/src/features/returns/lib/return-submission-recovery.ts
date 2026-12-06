import { getFriendlyApiErrorMessage } from '@/lib/api-error-message';
import { ApiError } from '@/lib/http';

/** A response loss is not proof a return/refund was rolled back. */
export function wasReturnCommitted(status: string, documentId?: string | null): boolean {
  return status === 'committed' || Boolean(documentId);
}
export function mayReleaseReturnIdempotencyKey(httpStatus: number, status: string): boolean {
  if (status === 'failed') return true;
  return Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus < 500 && status === 'not_found';
}

export interface ReturnOperationStatus {
  status: string;
  operationType?: string;
  documentId?: string | null;
  errorCode?: string | null;
  response?: unknown;
}

const GENERIC_OPERATION_FAILED = 'تعذر تنفيذ العملية المطلوبة.';

function storedRefusalCode(operation: ReturnOperationStatus): string | undefined {
  if (typeof operation.errorCode === 'string' && operation.errorCode.trim()) {
    return operation.errorCode.trim();
  }
  const response = operation.response;
  if (response && typeof response === 'object') {
    const code = (response as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  return undefined;
}

/**
 * INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL: when the status
 * check proves the attempt failed, its stored refusal is the
 * authoritative reason for the supervisor box. The original POST
 * error can reach ReturnsWorkspace as only the generic sentence
 * (live e2dda1c); discarding operation.response and rethrowing
 * that generic error hid the settled-trip reason + code even
 * though the status payload carried both under `response`.
 */
export function resolveReturnSubmissionError(error: unknown, operation?: ReturnOperationStatus | null): unknown {
  if (!operation || operation.status !== 'failed') return error;

  const message = getFriendlyApiErrorMessage(operation, GENERIC_OPERATION_FAILED);
  if (!message || message === GENERIC_OPERATION_FAILED) return error;

  const httpStatus =
    error && typeof error === 'object' && 'status' in error
      ? Number((error as { status?: number }).status)
      : 0;
  return new ApiError(message, httpStatus >= 400 && httpStatus < 600 ? httpStatus : 400, {
    code: storedRefusalCode(operation),
    details: operation,
  });
}
