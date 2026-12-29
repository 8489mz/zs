import { describe, expect, it, vi } from 'vitest';

const httpMock = vi.fn(async () => ({ overallStatus: 'matched', isValidForPosting: true, lines: [] }));
vi.mock('@/lib/http', () => ({ http: (...args: unknown[]) => httpMock(...(args as [])) }));

import { extractThreeWayMatchResult, goodsReceiptsApi } from './goods-receipts.api';

// INV-PURCHASE-ALERT-CONTRACTS: the three-way-match modal must speak the
// backend DTO's field names (allowOverride / tolerancePercentage). The
// old managerOverride / tolerancePercent names were rejected by the
// validation pipe as unknown fields, so manager override never worked.
describe('three-way match api contract', () => {
  it('sends allowOverride and tolerancePercentage, never managerOverride', async () => {
    await goodsReceiptsApi.verifyThreeWayMatch(7, {
      allowOverride: true,
      overrideScope: 'price_only',
      overrideReason: 'فرق سعر معتمد',
      tolerancePercentage: 2,
    });
    const [, init] = httpMock.mock.calls[httpMock.mock.calls.length - 1] as unknown as [string, { body: string }];
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      allowOverride: true,
      overrideScope: 'price_only',
      overrideReason: 'فرق سعر معتمد',
      tolerancePercentage: 2,
    });
    expect(body).not.toHaveProperty('managerOverride');
    expect(body).not.toHaveProperty('tolerancePercent');
  });

  it('extracts the match result carried by a 422 refusal', () => {
    const matchResult = { overallStatus: 'tolerance_exceeded', isValidForPosting: false, lines: [] };
    const err = { details: { error: { message: 'لم تجتز الفاتورة المطابقة الثلاثية.', matchResult } } };
    expect(extractThreeWayMatchResult(err)).toEqual(matchResult);
    expect(extractThreeWayMatchResult(new Error('x'))).toBeNull();
  });
});
