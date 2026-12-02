/* F12 (user decision 2026-12-02): a van rep must NEVER edit any price
 * of any product. The POS hides the product editor for a linked rep
 * (no edit affordance, no Ctrl+Alt+N add, no edit button) — the
 * server gate in catalog-product-write.service.ts is the real
 * enforcement; this hook only drives the affordance. A cashier who
 * is NOT a linked rep sees the editor exactly as today.
 *
 * The flag is the rep id linked to the signed-in user (phone match,
 * same scheme as resolveRepLinkedUserId), or null. retry: false so
 * a failed lookup never spins the POS; on error the hook returns
 * null, i.e. the editor stays visible and the server still blocks
 * a rep save.
 */
import { useQuery } from '@tanstack/react-query';
import { deliveryRepsApi } from '@/shared/api/delivery-reps.api';

export function useLinkedRep(): number | null {
  const { data } = useQuery({
    queryKey: ['linked-rep-me'],
    queryFn: () => deliveryRepsApi.linkedMe(),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  return data?.linkedRepId ?? null;
}
