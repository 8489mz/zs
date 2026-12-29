import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { vanSalesApi } from '../api/van-sales.api';

export function useVanShortageCase(id: number | null) {
  return useQuery({
    queryKey: ['van-shortage-case', id],
    queryFn: () => vanSalesApi.getShortageCase(Number(id)),
    enabled: Boolean(id && id > 0),
  });
}

export function useVanShortageCaseMutations(id: number | null) {
  const queryClient = useQueryClient();

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['van-shortage-case', id] });
    queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] });
    queryClient.invalidateQueries({ queryKey: ['van-waivers-audit'] });
    queryClient.invalidateQueries({ queryKey: ['accounting'] });
    queryClient.invalidateQueries({ queryKey: ['trial-balance'] });
  };

  const correctTransferMutation = useMutation({
    mutationFn: (vars: {
      payload: Parameters<typeof vanSalesApi.correctShortageAsTransfer>[1];
      idempotencyKey: string;
    }) => vanSalesApi.correctShortageAsTransfer(Number(id), vars.payload, vars.idempotencyKey),
    onSuccess: invalidate,
  });

  const markUnderReviewMutation = useMutation({
    mutationFn: (notes: string) => vanSalesApi.markShortageUnderReview(Number(id), { notes }),
    onSuccess: invalidate,
  });

  return {
    correctTransferMutation,
    markUnderReviewMutation,
  };
}

export function useVanWaiversAuditReport(params?: {
  dateFrom?: string;
  dateTo?: string;
  repId?: number;
  onlySoloOverride?: boolean;
}) {
  return useQuery({
    queryKey: ['van-waivers-audit', params],
    queryFn: () => vanSalesApi.getWaiversAuditReport(params),
  });
}
