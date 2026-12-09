import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { invalidateSalesDomain } from '@/app/query-invalidation';
import { queryKeys } from '@/app/query-keys';
import { salesApi } from '@/features/sales/api/sales.api';
import { buildSaleUpdatePayload } from '@/features/sales/contracts';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';
import type { Sale } from '@/types/domain';

export function useSaleActions(activeSaleId: string) {
  const queryClient = useQueryClient();
  const idempotency = useStableIdempotencyKey();

  const saleDetailQuery = useQuery({
    queryKey: queryKeys.saleDetail(activeSaleId),
    queryFn: () => salesApi.getById(activeSaleId),
    enabled: Boolean(activeSaleId)
  });

  const cancelMutation = useMutation({
    mutationFn: ({ saleId, reason, managerPin }: { saleId: string; reason: string; managerPin: string }) =>
      idempotency.run((key) => salesApi.cancel(saleId, reason, managerPin, key), {
        scope: `sale:cancel:${saleId}`,
        fingerprint: JSON.stringify({ saleId, reason }),
      }),
    onSuccess: async (_, variables) => {
      await invalidateSalesDomain(queryClient, { saleId: variables.saleId });
    }
  });

  const updateMutation = useMutation({
    mutationFn: ({ sale, payload }: { sale: Sale; payload: Parameters<typeof buildSaleUpdatePayload>[1] }) => {
      const built = buildSaleUpdatePayload(sale, payload);
      return idempotency.run((key) => salesApi.update(sale.id, built, key), {
        scope: `sale:update:${sale.id}`,
        fingerprint: JSON.stringify(built),
      });
    },
    onSuccess: async (_, variables) => {
      await invalidateSalesDomain(queryClient, { saleId: variables.sale.id });
    }
  });

  // INV-VAN-RETURN-LINKAGE-PAYMENT-LOCK: payment corrections go through
  // the dedicated endpoint, never through the edit payload.
  const adjustPaymentsMutation = useMutation({
    mutationFn: ({ saleId, payload }: { saleId: string; payload: { payments: Array<{ paymentChannel: string; amount: number }>; reason: string; managerPin?: string } }) =>
      idempotency.run((key) => salesApi.adjustPayments(saleId, payload, key), {
        scope: `sale:adjust-payments:${saleId}`,
        fingerprint: JSON.stringify({ saleId, payments: payload.payments, reason: payload.reason }),
      }),
    onSuccess: async (_, variables) => {
      await invalidateSalesDomain(queryClient, { saleId: variables.saleId });
    }
  });

  return {
    saleDetailQuery,
    cancelMutation,
    updateMutation,
    adjustPaymentsMutation
  };
}
