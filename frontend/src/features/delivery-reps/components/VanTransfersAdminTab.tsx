import { useQuery } from '@tanstack/react-query';
import { vanSalesApi, type InterVanTransferRecord } from '../api/van-sales.api';
import { RoutesKpiTransfers } from './van-routes-kpi/routes-kpi-transfers';

/**
 * Dedicated Daily Ops tab wrapper for inter-van transfers ("مناقلات سيارات الفان"),
 * moved alongside Requisitions and Vehicle Stock inside التشغيل اليومي.
 */
export function VanTransfersAdminTab() {
  const { data: transfers = [], isLoading } = useQuery<InterVanTransferRecord[]>({
    queryKey: ['van-admin-transfers'],
    queryFn: () => vanSalesApi.fetchAdminTransfers(),
    refetchInterval: 15000,
  });

  return <RoutesKpiTransfers transfers={transfers} isTransfersLoading={isLoading} />;
}
