/* F12 (user decision 2026-12-02): a van rep must NEVER edit any price
 * of any product. The POS hides the product editor for a linked rep
 * (no edit affordance, no Ctrl+Alt+N add, no edit button) — the
 * server gate in catalog-product-write.service.ts is the real
 * enforcement; this hook only drives the affordance. A cashier who
 * is NOT a linked rep sees the editor exactly as today.
 *
 * Three states, deliberately distinct:
 * - undefined: the /api/delivery-reps/linked-me lookup is still in
 *   flight — "not yet known". Callers MUST hide the editor while
 *   this holds (INV-POS-REP-LINK-LOADING-FAIL-CLOSED): returning
 *   null here showed the price fields to a rep until the response
 *   arrived, because null also means "not a rep".
 * - null: the lookup resolved to no linked rep, OR it failed
 *   (retry: false so a failed lookup never spins the POS). The
 *   editor stays visible and the server still blocks a rep save.
 * - number: the rep id linked to the signed-in user (phone match,
 *   same scheme as resolveRepLinkedUserId).
 */
import { useQuery } from '@tanstack/react-query';
import { deliveryRepsApi } from '@/shared/api/delivery-reps.api';

export function useLinkedRep(): number | null | undefined {
  const { data, isPending } = useQuery({
    queryKey: ['linked-rep-me'],
    queryFn: () => deliveryRepsApi.linkedMe(),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  if (isPending) return undefined;
  return data?.linkedRepId ?? null;
}
