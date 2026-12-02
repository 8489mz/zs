/*
 * New file: frontend/src/features/delivery-reps/api/van-sales/van-sales-admin-ops.spec.ts
 *
 * WHAT THIS PINS (INV-VAN-DTO-CALLER-PAYLOAD, P1 — supervisor-sweep
 * bug 2, live trial emad 2026-12-02): the route-schedule edit modal
 * (VanRoutesKpiAdminTab) passes its whole form object — including
 * customerId — as the body of setCustomerRouteSchedule, but the id is
 * a URL param and SetCustomerRouteScheduleDto rejects a customerId
 * body field (global pipe, forbidNonWhitelisted), so every route /
 * rep assignment 400d with "الحقل العميل غير مسموح إرساله" and the
 * assignment never persisted. The strip lives in the api boundary
 * (van-sales-admin-ops.ts), not in one call site, so every caller is
 * fixed.
 *
 * WHAT IS DRIVEN (real api function, mocked http): the request body
 * of setCustomerRouteSchedule.
 * - Case 1: a payload carrying customerId (the modal's whole form
 *   object) -> the sent body has NO customerId key, the id stays in
 *   the URL, and every other field passes through untouched.
 * - Case 2: a payload without customerId -> the body passes through
 *   unchanged (the strip removes nothing else).
 *
 * NOT DRIVEN: the backend route-schedule write itself (proven by
 * dto-delivery-reps-admin.spec.ts §11, which pins customerId must be
 * rejected on the DTO); the modal's onChange wiring (the strip is
 * the production behaviour, whatever the caller passes).
 */
import { describe, expect, it, vi } from 'vitest';

const { httpMock } = vi.hoisted(() => ({ httpMock: vi.fn() }));

vi.mock('@/lib/http', () => ({
  http: httpMock,
}));

import { vanAdminOpsApi } from './van-sales-admin-ops';

describe('vanAdminOpsApi.setCustomerRouteSchedule', () => {
  it('strips customerId from the body when the caller passes its whole form object', async () => {
    httpMock.mockResolvedValueOnce({ ok: true });
    await vanAdminOpsApi.setCustomerRouteSchedule(5, {
      route: 'خط 1',
      customerId: 5,
      assignedRepId: 3,
      assignedRepName: 'محسن',
      visitDays: ['sat', 'mon'],
      locationUrl: 'https://maps.example/1',
    } as Parameters<typeof vanAdminOpsApi.setCustomerRouteSchedule>[1] & { customerId: number });
    expect(httpMock).toHaveBeenCalledTimes(1);
    const [url, init] = httpMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('/api/van-sales/admin/customers/5/route-schedule');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body).not.toHaveProperty('customerId');
    expect(body).toMatchObject({
      route: 'خط 1',
      assignedRepId: 3,
      assignedRepName: 'محسن',
      visitDays: ['sat', 'mon'],
      locationUrl: 'https://maps.example/1',
    });
  });

  it('passes a payload without customerId through unchanged', async () => {
    httpMock.mockResolvedValueOnce({ ok: true });
    await vanAdminOpsApi.setCustomerRouteSchedule(7, {
      route: 'خط 2',
      assignedRepId: null,
    });
    expect(httpMock).toHaveBeenCalledTimes(1);
    const [url, init] = httpMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('/api/van-sales/admin/customers/7/route-schedule');
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body).toEqual({ route: 'خط 2', assignedRepId: null });
  });
});
