import { describe, expect, it } from 'vitest';
import { getTransferStatusMeta } from './transfer-status';

describe('getTransferStatusMeta', () => {
  it('localizes known transfer statuses into Arabic labels with consistent badge styling', () => {
    expect(getTransferStatusMeta('received').label).toBe('مستلم');
    expect(getTransferStatusMeta('sent').label).toBe('مرسل / قيد الاستلام');
    expect(getTransferStatusMeta('in_transit').label).toBe('مرسل / قيد الاستلام');
    expect(getTransferStatusMeta('pending').label).toBe('قيد الانتظار');
    expect(getTransferStatusMeta('cancelled').label).toBe('ملغي');
    expect(getTransferStatusMeta('draft').label).toBe('مسودة');
  });

  it('handles unknown or empty values gracefully', () => {
    expect(getTransferStatusMeta(null).label).toBe('—');
    expect(getTransferStatusMeta('custom_status').label).toBe('custom_status');
  });
});
