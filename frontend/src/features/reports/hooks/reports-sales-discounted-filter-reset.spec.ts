/*
 * R10-P2-2 A20: /reports/sales "المخصومة فقط" (discounted only) reset.
 *
 * THE GAP: ticking the discounted-only toggle in the sales report and
 * then changing branch/warehouse (or user) left the checkbox checked,
 * so the new scope silently stayed narrowed to discounted invoices.
 * Nothing on the location/user change path cleared the toggle; only
 * the full range reset did.
 *
 * THE RULE: changing branch/warehouse or user clears BOTH the draft
 * toggle and the submitted flag, so neither the checkbox nor the
 * running report keeps the old scope's discounted-only filter. The
 * toggle itself still works when switched on deliberately in the new
 * scope and still submits through applyScope. Re-selecting the same
 * location/user is not a change and keeps the toggle.
 *
 * Drives the REAL useReportsWorkspaceState hook (the state the
 * controller exposes raw to ReportsWorkspace).
 */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useReportsWorkspaceState } from '@/features/reports/hooks/useReportsWorkspaceState';

function armDiscountedOnly(result: { current: ReturnType<typeof useReportsWorkspaceState> }) {
  act(() => result.current.setDiscountedOnly(true));
  act(() => result.current.applyScope());
  expect(result.current.discountedOnly).toBe(true);
  expect(result.current.submittedDiscountedOnly).toBe(true);
}

describe('reports sales discounted-only filter reset (A20)', () => {
  it('changing branch/warehouse clears draft and submitted discounted-only', () => {
    const { result } = renderHook(() => useReportsWorkspaceState());
    armDiscountedOnly(result);

    act(() => result.current.setLocationId('warehouse-2'));

    expect(result.current.locationId).toBe('warehouse-2');
    expect(result.current.discountedOnly).toBe(false);
    expect(result.current.submittedDiscountedOnly).toBe(false);
  });

  it('changing user clears draft and submitted discounted-only', () => {
    const { result } = renderHook(() => useReportsWorkspaceState());
    armDiscountedOnly(result);

    act(() => result.current.setUserId('user-7'));

    expect(result.current.userId).toBe('user-7');
    expect(result.current.discountedOnly).toBe(false);
    expect(result.current.submittedDiscountedOnly).toBe(false);
  });

  it('the toggle still works deliberately in the new scope and submits', () => {
    const { result } = renderHook(() => useReportsWorkspaceState());
    armDiscountedOnly(result);
    act(() => result.current.setLocationId('warehouse-2'));
    expect(result.current.discountedOnly).toBe(false);

    act(() => result.current.setDiscountedOnly(true));
    act(() => result.current.applyScope());

    expect(result.current.discountedOnly).toBe(true);
    expect(result.current.submittedDiscountedOnly).toBe(true);
    expect(result.current.submittedLocationId).toBe('warehouse-2');
  });

  it('re-selecting the same location/user is not a change and keeps the toggle', () => {
    const { result } = renderHook(() => useReportsWorkspaceState());
    act(() => result.current.setLocationId('warehouse-2'));
    act(() => result.current.setUserId('user-7'));
    armDiscountedOnly(result);

    act(() => result.current.setLocationId('warehouse-2'));
    act(() => result.current.setUserId('user-7'));

    expect(result.current.discountedOnly).toBe(true);
    expect(result.current.submittedDiscountedOnly).toBe(true);
  });
});
