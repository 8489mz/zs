import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/app/query-keys';
import { salesApi } from '@/features/sales/api/sales.api';
import { isSellableProduct } from '@/lib/domain/inventory';
import { matchTransactionSearch } from '@/lib/domain/transactions';
import { todayLocalDateKey } from '@/lib/format';

export function useSalesOverview(search: string) {
  const salesQuery = useQuery({ queryKey: queryKeys.sales, queryFn: salesApi.list });
  const productsQuery = useQuery({ queryKey: queryKeys.products, queryFn: salesApi.products });

  const availableProducts = useMemo(() => (productsQuery.data || []).filter(isSellableProduct), [productsQuery.data]);
  const filteredRows = useMemo(() => {
    const rows = salesQuery.data || [];
    return rows.filter((sale) => matchTransactionSearch(sale, search));
  }, [salesQuery.data, search]);

  const todayIso = todayLocalDateKey();
  // INV-MONEY-4-INDICATORS (4a): key the row by the operator-local
  // calendar day of its instant, the same keying as `todayIso` above.
  // The old UTC slice (String(date).slice(0, 10)) dropped the sale
  // issued 00:25 EET — Dec 2 22:25 UTC — out of "today" (live emad
  // case: home 1,820/3 vs log 2,680/4). Rows with no date stay out.
  const todaySales = useMemo(() => (salesQuery.data || []).filter((sale) => sale.date ? todayLocalDateKey(new Date(sale.date)) === todayIso : false), [salesQuery.data, todayIso]);
  const totals = useMemo(() => ({
    totalSales: (salesQuery.data || []).reduce((sum, sale) => sum + Number(sale.total || 0), 0),
    todaySalesTotal: todaySales.reduce((sum, sale) => sum + Number(sale.total || 0), 0)
  }), [salesQuery.data, todaySales]);

  return { salesQuery, productsQuery, availableProducts, filteredRows, todaySales, totals };
}
