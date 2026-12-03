export interface TreasuryTransferNormalizedPayload {
  fromAccountId: number;
  toAccountId: number;
  amount: number;
  note?: string;
}

export interface TreasuryTransferAttempt {
  requestKey: string;
  fingerprint: string;
}

export function treasuryTransferFingerprint(payload: TreasuryTransferNormalizedPayload): string {
  return JSON.stringify([
    payload.fromAccountId,
    payload.toAccountId,
    payload.amount,
    payload.note ?? '',
  ]);
}

function generateRequestKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `trf-${crypto.randomUUID()}`;
  }
  return `trf-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function acquireTreasuryTransferAttempt(
  current: TreasuryTransferAttempt | null,
  payload: TreasuryTransferNormalizedPayload,
): TreasuryTransferAttempt {
  const fingerprint = treasuryTransferFingerprint(payload);
  if (current && current.fingerprint === fingerprint) {
    return current;
  }
  return {
    requestKey: generateRequestKey(),
    fingerprint,
  };
}

export function mayReleaseTreasuryTransferAttempt(error: unknown): boolean {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : 0;
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}
