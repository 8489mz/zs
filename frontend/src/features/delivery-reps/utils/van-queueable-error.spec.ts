import { describe, expect, it } from 'vitest';
import { isVanOfflineQueueableError } from '@/features/delivery-reps/pages/van-sales-mobile/van-queueable-error';

describe('isVanOfflineQueueableError', () => {
  it.each([0, 408, 502, 503, 504])(
    'queues unknown-outcome status %i',
    (status) => {
      expect(
        isVanOfflineQueueableError(Object.assign(new Error('x'), { status })),
      ).toBe(true);
    },
  );

  it('queues the deploy maintenance refusal and network failures', () => {
    expect(
      isVanOfflineQueueableError(
        Object.assign(new Error('maintenance'), {
          status: 503,
          code: 'maintenance',
        }),
      ),
    ).toBe(true);
    expect(
      isVanOfflineQueueableError(
        Object.assign(new Error('down'), { status: 0, code: 'network_error' }),
      ),
    ).toBe(true);
    expect(isVanOfflineQueueableError(new TypeError('Failed to fetch'))).toBe(
      true,
    );
  });

  it.each([400, 401, 403, 409, 422, 429, 500])(
    'never queues a definite refusal or unknown 5xx status %i',
    (status) => {
      expect(
        isVanOfflineQueueableError(Object.assign(new Error('x'), { status })),
      ).toBe(false);
    },
  );

  it('never queues a non-error', () => {
    expect(isVanOfflineQueueableError(null)).toBe(false);
    expect(isVanOfflineQueueableError('boom')).toBe(false);
    expect(isVanOfflineQueueableError(new Error('validation failed'))).toBe(
      false,
    );
  });
});
