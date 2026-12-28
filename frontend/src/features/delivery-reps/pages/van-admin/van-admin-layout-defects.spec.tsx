import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AdminNavTabs } from '@/features/delivery-reps/pages/van-admin/admin-nav-tabs';
import { RoutesKpiScheduling } from '../../components/van-routes-kpi/routes-kpi-scheduling';
import { RepsTable } from '../../components/van-reports/reps-table';
import { SalesTable } from '../../components/van-reports/tab-tables';
import { CustodyTable } from '../../components/van-reports/trips-tables';

describe('van admin layout defects (tabs truncation, route badge stacking, clipped tables)', () => {
  it('AdminNavTabs never truncates Arabic tab names with ellipsis and keeps uniform fontWeight 600', () => {
    const { container } = render(
      <AdminNavTabs
        activeTab="trips"
        pendingRequisitions={[]}
        pendingReturns={[]}
        pendingSwaps={[]}
        pendingShortagesCount={0}
        setActiveTab={vi.fn()}
        setSearchParams={vi.fn() as never}
        suspicionEventsCount={3}
        isRepsLoading={false}
        vanDrivers={[{ id: 1, name: 'حسين', is_active: true } as never]}
        preSalesEnabled={false}
      />,
    );

    // INV-VAN-ADMIN-TABS-GROUPED (2026-12-27): 16 flat tabs became
    // 6 logical groups; every tab stays reachable through its group
    // (no function lost) and names are never truncated.
    for (const groupLabel of [
      'التشغيل اليومي',
      'الحسابات والمراجعة',
      'المرتجعات والتالف',
      'الرقابة والميدان',
      'البيع والتارجت',
      'المناديب والعربيات',
    ]) {
      expect(screen.getByText(groupLabel)).toBeTruthy();
    }
    // Active group (trips) tabs are visible without any click.
    expect(screen.getByText('رحلات التوزيع')).toBeTruthy();
    expect(screen.getByText('أذونات التحميل')).toBeTruthy();
    expect(screen.getByText('مخزن السيارة والجرد')).toBeTruthy();
    expect(screen.getByText('مناقلات سيارات الفان')).toBeTruthy();

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.length).toBe(10); // 6 groups + 4 active-group tabs (presales locked)
    for (const btn of buttons) {
      expect(btn.style.fontWeight).toBe('600');
      expect(btn.style.textOverflow).not.toBe('ellipsis');
      for (const span of Array.from(btn.querySelectorAll('span'))) {
        expect(span.style.textOverflow).not.toBe('ellipsis');
        expect(span.style.overflow).not.toBe('hidden');
      }
    }
  });

  it('AdminNavTabs groups reach every tab and aggregate pending counts on the group', () => {
    const setActiveTab = vi.fn();
    const { rerender } = render(
      <AdminNavTabs
        activeTab="trips"
        pendingRequisitions={[{} as never]}
        pendingReturns={[{} as never, {} as never]}
        pendingSwaps={[]}
        pendingShortagesCount={0}
        setActiveTab={setActiveTab}
        setSearchParams={vi.fn() as never}
        suspicionEventsCount={3}
        isRepsLoading={false}
        vanDrivers={[]}
        preSalesEnabled={false}
      />,
    );
    // Pending returns (2) aggregate onto their closed group; radar
    // suspicion (3) onto الرقابة والميدان — alerts never hide.
    expect(screen.getByText('المرتجعات والتالف').closest('button')?.textContent).toContain('2');
    expect(screen.getByText('الرقابة والميدان').closest('button')?.textContent).toContain('3');
    // Clicking a group opens its first tab.
    fireEvent.click(screen.getByText('المناديب والعربيات'));
    expect(setActiveTab).toHaveBeenCalledWith('drivers');
    // Deep link to a tab in another group shows that group's tabs.
    rerender(
      <AdminNavTabs
        activeTab="reversals"
        pendingRequisitions={[]}
        pendingReturns={[]}
        pendingSwaps={[]}
        pendingShortagesCount={0}
        setActiveTab={setActiveTab}
        setSearchParams={vi.fn() as never}
        suspicionEventsCount={0}
        isRepsLoading={false}
        vanDrivers={[]}
        preSalesEnabled={false}
      />,
    );
    expect(screen.getByText('العمليات العكسية')).toBeTruthy();
    expect(screen.getByText('مراجعة التحويلات')).toBeTruthy();
    expect(screen.getByText('تسويات وحسابات المناديب')).toBeTruthy();
  });

  it('RoutesKpiScheduling renders multi-word route names as one unbroken pill (never split into stacked word blocks)', () => {
    const { container } = render(
      <RoutesKpiScheduling
        routeFilter="all"
        handleOptimizeSupervisorRoute={vi.fn(async () => {})}
        isOptimizingRoute={false}
        customerRoutes={[
          {
            customerId: 101,
            customerName: 'ماركت النيل',
            customerPhone: '01001234567',
            customerAddress: 'شارع الثلاثيني',
            customerCode: 'C-0101',
            route: 'حي العرب والمناخ',
            routes: ['حي العرب والمناخ'],
            routeSequence: 1,
            visitDays: ['saturday', 'monday'],
            assignedRepId: 1,
            assignedRepNames: ['حسين'],
            assignedRepName: 'حسين',
            balance: 1500,
            creditLimit: 5000,
          },
        ]}
        customerSearch=""
        setCustomerSearch={vi.fn()}
        repFilter="all"
        setRepFilter={vi.fn()}
        repFilterOptions={[{ value: 'all', label: 'الكل' }]}
        setRouteFilter={vi.fn()}
        routeFilterOptions={[{ value: 'all', label: 'الكل' }]}
        selectedCustomerIds={[]}
        setBulkRepId={vi.fn()}
        setBulkRouteInput={vi.fn()}
        setBulkApplyDays={vi.fn()}
        setBulkVisitDays={vi.fn()}
        setBulkModalOpen={vi.fn()}
        setSelectedCustomerIds={vi.fn()}
        isRoutesLoading={false}
        isAllSelected={false}
        toggleSelectAll={vi.fn()}
        toggleSelectCustomer={vi.fn()}
        openScheduleModal={vi.fn()}
      />,
    );

    const routePill = screen.getByText('حي العرب والمناخ');
    expect(routePill.tagName).toBe('SPAN');
    expect(routePill.style.display).toBe('inline-block');
    // Must never split words into nested block spans.
    expect(routePill.querySelectorAll('span').length).toBe(0);

    // Table has balanced colgroup matching 9 headers.
    const cols = container.querySelectorAll('colgroup col');
    const ths = container.querySelectorAll('thead th');
    expect(cols.length).toBe(9);
    expect(ths.length).toBe(9);
  });

  it('VanReports tables use proportional colgroups and wrapping headers so leftmost RTL columns are never clipped', () => {
    const emptyRep = {
      repId: 1,
      repName: 'حسين',
      tripCount: 2,
      hasOpenTrip: false,
      hasSettledTrip: true,
      grossSales: 1000,
      netSalesInclTax: 1000,
      netBeforeTax: 1000,
      taxAmount: 0,
      invoiceCount: 5,
      unverifiedSplitAmount: 0,
      cashSales: 600,
      creditSales: 400,
      electronicSales: 0,
      approvedReturns: 0,
      returnsPct: 0,
      pendingReturnsCount: 0,
      creditCollections: 200,
      creditCollectionsCash: 200,
      creditCollectionsElectronic: 0,
      netCreditMovement: 200,
      swapPriceDiff: 0,
      expectedCashToHandOver: 800,
      expenses: 0,
      expenseReimbursementDue: 0,
      shortage: 0,
      overage: 0,
      visits: { total: 5, sale: 4, collectionOnly: 0, negative: 1, saleRate: 80, productiveRate: 80 },
    };

    const { container: repsContainer } = render(
      <RepsTable reps={[emptyRep]} totals={emptyRep} selectedRepId={undefined} onSelectRep={vi.fn()} />,
    );
    const repCols = Array.from(repsContainer.querySelectorAll('colgroup col')).map((c) =>
      parseFloat((c as HTMLElement).style.width),
    );
    expect(repCols.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 1);
    // Leftmost columns (shortage/overage + visits) must be >= 10% (previously 8% clipped!).
    expect(repCols[6]).toBeGreaterThanOrEqual(10);
    expect(repCols[7]).toBeGreaterThanOrEqual(10);
    for (const th of Array.from(repsContainer.querySelectorAll('thead th'))) {
      expect((th as HTMLElement).style.whiteSpace).not.toBe('nowrap');
    }

    const { container: salesContainer } = render(<SalesTable rows={[]} timezone="Africa/Cairo" />);
    expect(salesContainer.querySelectorAll('colgroup col').length).toBe(7);
    for (const th of Array.from(salesContainer.querySelectorAll('thead th'))) {
      expect((th as HTMLElement).style.whiteSpace).not.toBe('nowrap');
    }

    const { container: custodyContainer } = render(<CustodyTable rows={[]} />);
    expect(custodyContainer.querySelectorAll('colgroup col').length).toBe(12);
  });

  it('no audited van admin table places a wide minWidth table inside an overflow:hidden box without overflowX:auto', () => {
    const auditedFiles = [
      'src/features/delivery-reps/components/VanDamagedSwapsAdminTab.tsx',
      'src/features/delivery-reps/components/VanFieldReturnsAdminTab.tsx',
      'src/features/delivery-reps/components/van-routes-kpi/routes-kpi-transfers.tsx',
      'src/features/delivery-reps/components/van-routes-kpi/routes-kpi-scheduling.tsx',
      'src/features/delivery-reps/components/van-reports/reps-table.tsx',
      'src/features/delivery-reps/components/van-reports/tab-tables.tsx',
    ];
    for (const rel of auditedFiles) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8');
      // INV-VAN-REPORTS-TABLE-FIT: a table with no fixed pixel
      // min-width fits its card and wraps, so it needs no scroll;
      // a wide fixed-width table must scroll, never clip.
      const wideFixed = /minWidth:\s*'?\d+px/.test(src) || /minWidth="\d+px"/.test(src);
      if (wideFixed) {
        expect(src, `${rel} wide table must provide overflowX: 'auto'`).toContain("overflowX: 'auto'");
      }
      // Guard against the old broken split-word route hack ever returning.
      expect(src).not.toContain(".split(/\\s+/).map((w: string, wi: number) => (<span key={wi} style={{ display: 'block' }}>");
    }
  });
});
