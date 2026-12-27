import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearReprintQueue, enqueueReprint } from '@/lib/pos-printing/reprint-queue';
import { PosFailedPrints } from './PosFailedPrints';

describe('PosFailedPrints', () => {
  beforeEach(() => clearReprintQueue());

  it('shows nothing while every print succeeds', () => {
    const { container } = render(<PosFailedPrints />);
    expect(container.firstChild).toBeNull();
  });

  it('counts, labels, retries and dismisses failed documents', async () => {
    const retry = vi.fn().mockResolvedValue('printed');
    render(<PosFailedPrints />);
    act(() => {
      enqueueReprint('receipt-1', retry);
      enqueueReprint('kitchen-2', vi.fn(), true);
    });
    fireEvent.click(screen.getByRole('button', { name: /طباعة متعثرة \(2\)/ }));
    expect(screen.getByText('receipt-1')).toBeTruthy();
    expect(screen.getByText(/راجع الطابعة/)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'إعادة الطباعة' })[0]);
    });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('receipt-1')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'تجاهل' }));
    expect(screen.queryByText('kitchen-2')).toBeNull();
  });
});
