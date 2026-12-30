import { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { invalidatePurchasesDomain } from '@/app/query-invalidation';
import { purchasesApi, type PurchaseMutationResult } from '@/features/purchases/api/purchases.api';
import { buildPurchaseUpdatePayload } from '@/features/purchases/contracts';
import type { Purchase } from '@/types/domain';
import { currencyMoneyDigits } from '@/shared/utils/money';
import { getGlobalSystemCurrency } from '@/lib/currencies';

export function usePurchaseActions(onUpdateSuccess?: (result: PurchaseMutationResult) => void) {
  const queryClient = useQueryClient();
  // INV-PURCHASE-CANCEL-AMEND: one stable idempotency key per amend
  // payload — a retry of the same correction replays, an edited
  // payload mints a fresh key (the new-purchase-order submit pattern).
  const amendKeyRef = useRef<{ key: string; payloadString: string } | null>(null);

  const cancelMutation = useMutation({
    mutationFn: ({ purchaseId, reason, managerPin }: { purchaseId: string; reason: string; managerPin: string }) => purchasesApi.cancel(purchaseId, reason, managerPin),
    onSuccess: async (_, variables) => {
      await invalidatePurchasesDomain(queryClient, { purchaseId: variables.purchaseId });
    }
  });

  const updateMutation = useMutation({
    // INV-FE2-FRONTEND-BOOK-DIGITS: the purchase carries no currency of
    // its own, so the discount rounds at the tenant's book digits.
    mutationFn: ({ purchase, payload }: { purchase: Purchase; payload: Parameters<typeof buildPurchaseUpdatePayload>[1] }) => purchasesApi.update(purchase.id, buildPurchaseUpdatePayload(purchase, payload, currencyMoneyDigits(getGlobalSystemCurrency()))),
    onSuccess: async (result, variables) => {
      await invalidatePurchasesDomain(queryClient, { purchaseId: variables.purchase.id });
      onUpdateSuccess?.(result);
    }
  });

  const amendMutation = useMutation({
    mutationFn: ({ purchase, payload }: { purchase: Purchase; payload: Omit<Parameters<typeof buildPurchaseUpdatePayload>[1], 'items'> & { items: Array<{ productId: string; qty: number; bonusQty?: number; cost: number; unitName: string; unitMultiplier: number; locationId?: string; categoryId?: string; batchNumber?: string }> } }) => {
      // Replacement built explicitly from the original invoice (never
      // through contracts.ts): every header field the amend must carry
      // over, bonus quantity included.
      const replacement: Record<string, unknown> = {
        supplierId: Number(purchase.supplierId),
        paymentType: payload.paymentType === 'credit' ? 'credit' : 'cash',
        ...(purchase.cashSource ? { cashSource: purchase.cashSource } : {}),
        discount: Number(payload.discount || 0),
        taxRate: Number(purchase.taxRate || 0),
        pricesIncludeTax: Boolean(purchase.pricesIncludeTax),
        note: payload.note || '',
        ...((payload.supplierInvoiceNo !== undefined ? payload.supplierInvoiceNo : purchase.supplierInvoiceNo)
          ? { supplierInvoiceNo: payload.supplierInvoiceNo !== undefined ? payload.supplierInvoiceNo : purchase.supplierInvoiceNo }
          : {}),
        ...(payload.confirmedNoSupplierInvoiceNo ? { confirmedNoSupplierInvoiceNo: true } : {}),
        ...(purchase.branchId ? { branchId: Number(purchase.branchId) } : {}),
        ...(purchase.locationId ? { locationId: Number(purchase.locationId) } : {}),
        items: payload.items.map((item) => ({
          productId: Number(item.productId),
          qty: Number(item.qty),
          bonusQty: Number(item.bonusQty || 0),
          cost: Number(item.cost),
          unitName: item.unitName,
          unitMultiplier: Number(item.unitMultiplier || 1),
          ...(item.locationId ? { locationId: Number(item.locationId) } : {}),
          ...(item.categoryId ? { categoryId: Number(item.categoryId) } : {}),
          ...(item.batchNumber ? { batchNumber: item.batchNumber } : {}),
        })),
      };
      const body = {
        reason: String(payload.editReason || '').trim(),
        managerPin: String(payload.managerPin || '').trim(),
        replacement,
      };
      const payloadString = JSON.stringify({ purchaseId: purchase.id, ...body, managerPin: undefined });
      if (!amendKeyRef.current || amendKeyRef.current.payloadString !== payloadString) {
        amendKeyRef.current = { key: crypto.randomUUID(), payloadString };
      }
      return purchasesApi.amend(purchase.id, body, amendKeyRef.current.key);
    },
    onSuccess: async (result, variables) => {
      amendKeyRef.current = null;
      await invalidatePurchasesDomain(queryClient, { purchaseId: variables.purchase.id });
      onUpdateSuccess?.(result);
    }
  });

  return {
    cancelMutation,
    updateMutation,
    amendMutation
  };
}
