import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { VanCustomerLocationAdminTab } from './VanCustomerLocationAdminTab';

/* INV-VAN-GPS-MANAGER-POLISH: manager searches by customer name,
 * not by numeric id, and the copy says points are visit/sale
 * instants with no continuous live tracking. */
describe('VanCustomerLocationAdminTab', () => {
  it('searches by name and states no live tracking', () => {
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <VanCustomerLocationAdminTab />
      </QueryClientProvider>,
    );
    expect(screen.getByPlaceholderText(/ابحث باسم العميل/)).toBeInTheDocument();
    expect(screen.getByText(/لا يوجد تتبع مباشر مستمر/)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('رقم العميل')).not.toBeInTheDocument();
  });
});
