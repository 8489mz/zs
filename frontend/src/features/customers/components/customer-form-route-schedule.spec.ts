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
 * ROUND 4, PACKAGE 1 (INV-CUSTOMER-EDIT-ROUTE-PERSISTS, live trial
 * emad 2026-12-03: C-3069 → Mohsen, خط اختبار 1, Thursday — the routes
 * table saves the assignment but the customer EDIT form reopened
 * empty):
 * - (a) buildCustomerPayload (useCustomerActions): the update payload
 *   was built from the scalars only, so the edit form dropped the
 *   form's metadata (route, district, location_url, customer_code,
 *   visit_days, assigned_rep_ids, rep_schedules) AND priceListId on
 *   every save. The payload now carries both, mirroring the P8 create
 *   payload. Cases: metadata carried; a null price list carried
 *   (clears the assignment); no metadata / no priceListId key when
 *   the form has neither (an empty metadata object must not reach
 *   the backend — the update replaces metadata with it).
 * - (b) hasRouteScheduleToApply, the P7 follow-up: visit days, a
 *   location URL or a district entered ALONE were still dropped by
 *   the guard, which only looked at route / rep / code. Cases:
 *   visit-days-only / location-only / district-only -> apply; all of
 *   the new fields empty -> skip. The edit post-save write itself
 *   (CustomerEditorCard) is pinned by CustomerEditorCard.spec.tsx —
 *   the wrapped onSuccess applies the staged values with
 *   setCustomerRouteSchedule once the update succeeds.
 * - (c) SKIPPED by design, verified in code: the backend
 *   route-schedule write (van-routes-supervisor.slice.ts
 *   setCustomerRouteSchedule) ALREADY persists route,
 *   assigned_rep_id(s), visit_days, location_url and customer_code
 *   into customers.metadata — the edit form prefills from metadata,
 *   so a routes-table assignment shows on reopen once (a) and (b)
 *   land. District is the only Distribution field the write does not
 *   persist (SetCustomerRouteScheduleDto has no district field); it
 *   reaches the server through the update metadata payload instead,
 *   and the routes-table read does not consume it.
 *
 * NOT DRIVEN: the full CustomerForm / CustomerEditorCard render
 * (heavy: settings, profiles, price lists, draft guards — the helper
 * and the payload builder ARE the decisions under test, and the
 * EditorCard spec drives the post-save write through the mocked
 * update hook); the backend customer_code / metadata persist itself
 * (proven by the route-schedule service, which merges the fields
 * into metadata.customer_code / route / visit_days / location_url /
 * assigned_rep_ids).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { hasRouteScheduleToApply } from './CustomerForm';
import { buildCustomerPayload } from '../hooks/useCustomerActions';
import type { CustomerFormOutput } from '@/features/customers/schemas/customer.schema';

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

  it('applies the write when only visit days were entered (P7 follow-up)', () => {
    expect(hasRouteScheduleToApply({ visitDays: ['Thursday'] })).toBe(true);
  });

  it('applies the write when only a location URL was entered (P7 follow-up)', () => {
    expect(hasRouteScheduleToApply({ locationUrl: 'https://maps.google.com/?q=30,31' })).toBe(true);
  });

  it('applies the write when only a district was entered (P7 follow-up)', () => {
    expect(hasRouteScheduleToApply({ district: 'حي الزهور' })).toBe(true);
  });

  it('still skips the write when the new fields are all empty', () => {
    expect(hasRouteScheduleToApply({ visitDays: [], locationUrl: '', district: '' })).toBe(false);
    expect(hasRouteScheduleToApply({ visitDays: [], locationUrl: undefined, district: undefined })).toBe(false);
  });
});

describe('buildCustomerPayload (INV-CUSTOMER-EDIT-ROUTE-PERSISTS)', () => {
  const base = {
    name: 'محل اختبار',
    phone: '',
    address: '',
    balance: 0,
    type: 'cash',
    creditLimit: 0,
  } as CustomerFormOutput;

  it('carries the Distribution metadata through on edit', () => {
    const payload = buildCustomerPayload({
      ...base,
      priceListId: 4,
      metadata: {
        route: 'خط اختبار 1',
        district: 'حي الزهور',
        location_url: 'https://maps.google.com/?q=30,31',
        customer_code: 'C-3069',
        visit_days: ['Thursday'],
        assigned_rep_ids: [5],
        assigned_rep_id: 5,
        rep_schedules: [],
      },
    });
    const metadata = (payload as { metadata?: Record<string, unknown> }).metadata;
    expect(metadata?.route).toBe('خط اختبار 1');
    expect(metadata?.district).toBe('حي الزهور');
    expect(metadata?.location_url).toBe('https://maps.google.com/?q=30,31');
    expect(metadata?.customer_code).toBe('C-3069');
    expect(metadata?.visit_days).toEqual(['Thursday']);
    expect(metadata?.assigned_rep_ids).toEqual([5]);
    expect((payload as { priceListId?: number | null }).priceListId).toBe(4);
  });

  it('carries a null price list (clears the assignment)', () => {
    const payload = buildCustomerPayload({ ...base, priceListId: null });
    expect('priceListId' in payload).toBe(true);
    expect((payload as { priceListId?: number | null }).priceListId).toBeNull();
  });

  it('carries no metadata key when the form has none, and no priceListId key when absent', () => {
    const payload = buildCustomerPayload(base);
    expect('metadata' in payload).toBe(false);
    expect('priceListId' in payload).toBe(false);
  });

  it('carries no metadata key for an empty metadata object', () => {
    const payload = buildCustomerPayload({ ...base, metadata: {} });
    expect('metadata' in payload).toBe(false);
  });
});

describe('INV-CUSTOMER-EDIT-ROUTE-PERSISTS', () => {
  it('is recorded in ARCHITECTURE_INVARIANTS.md exactly once', () => {
    const frontendDir = path.resolve(__dirname, '../../../..');
    const invariantsPath = path.join(frontendDir, '..', 'ARCHITECTURE_INVARIANTS.md');
    expect(fs.existsSync(invariantsPath)).toBe(true);
    const content = fs.readFileSync(invariantsPath, 'utf8');
    expect(content.match(/INV-CUSTOMER-EDIT-ROUTE-PERSISTS/g) || []).toHaveLength(1);
    expect(content).toContain('customer-form-route-schedule.spec.ts');
  });
});
