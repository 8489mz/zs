/*
 * New file: frontend/src/features/customers/components/customer-form-route-schedule.spec.ts
 *
 * WHAT THIS PINS (INV-VAN-CUSTOMER-CODE-HONORED, P7 — supervisor-sweep:
 * "customer code ignored", live trial emad 2026-12-02): the customer
 * create call sends no metadata, so the route-schedule write after
 * create is the only way the entered Distribution values (route, rep,
 * code) reach the server — and the backend stores the code in
 * metadata.customer_code. The write must fire whenever ANY of them
 * was entered. Before this package the guard only looked at route /
 * rep, so a code typed on its own (no route, no rep) was silently
 * dropped and the "كود المحل / المنفذ الفريد" input was dead.
 *
 * WHAT IS DRIVEN (pure helper, no rendering): hasRouteScheduleToApply.
 * - Case 1: code only -> apply (the bug: the old guard said no).
 * - Case 2: route only -> apply.
 * - Case 3: rep only -> apply.
 * - Case 4: nothing entered -> do not apply (no pointless write).
 *
 * NOT DRIVEN: the full CustomerForm render (heavy: settings, profiles,
 * price lists, draft guards — the helper IS the decision under test);
 * the backend customer_code persist itself (proven by the route-schedule
 * service, which merges customerCode into metadata.customer_code).
 */
import { describe, expect, it } from 'vitest';
import { hasRouteScheduleToApply } from './CustomerForm';

describe('hasRouteScheduleToApply', () => {
  it('applies the write when only a customer code was entered', () => {
    expect(hasRouteScheduleToApply({ customerCode: 'CUST-1042' })).toBe(true);
  });

  it('applies the write when only a route was entered', () => {
    expect(hasRouteScheduleToApply({ route: 'خط 1' })).toBe(true);
  });

  it('applies the write when only a rep was assigned', () => {
    expect(hasRouteScheduleToApply({ assignedRepId: 3 })).toBe(true);
  });

  it('skips the write when nothing was entered', () => {
    expect(hasRouteScheduleToApply({})).toBe(false);
    expect(hasRouteScheduleToApply({ route: '', assignedRepId: null, customerCode: undefined })).toBe(false);
  });
});
