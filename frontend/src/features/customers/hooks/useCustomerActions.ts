import { useMutation, useQueryClient } from '@tanstack/react-query';
import { invalidateCatalogDomain } from '@/app/query-invalidation';
import { customersApi } from '@/features/customers/api/customers.api';
import type { CustomerFormOutput } from '@/features/customers/schemas/customer.schema';

/**
 * INV-CUSTOMER-EDIT-ROUTE-PERSISTS (round 4, package 1): the update
 * payload used to be built from the scalar fields only, so every
 * Distribution value typed in the edit form (route, district, location
 * URL, shop code, visit days, rep assignment, rep schedules) and the
 * assigned price list never reached the server on edit — the form
 * saved the scalars and silently dropped the rest, and the edit form
 * reopened empty even though the routes table held the assignment
 * (live trial emad 2026-12-03: C-3069 → Mohsen, خط اختبار 1,
 * Thursday). The payload now carries the form's metadata and
 * priceListId, exactly like the create payload (P8); the backend
 * update merges metadata into customers.metadata and resolves
 * priceListId only when the key is present (absent = unchanged, null
 * clears). An empty metadata object carries no key: the backend
 * treats a present-but-empty metadata as a replace-with-empty.
 */
export function buildCustomerPayload(values: CustomerFormOutput) {
  const storeCreditBalance =
    'storeCreditBalance' in values && values.storeCreditBalance !== undefined && values.storeCreditBalance !== null
      ? Number(values.storeCreditBalance || 0)
      : 0;

  return {
    name: values.name,
    phone: values.phone || '',
    address: values.address || '',
    balance: Number(values.balance || 0),
    type: values.type,
    creditLimit: Number(values.creditLimit || 0),
    creditUnlimited: Boolean(values.creditUnlimited),
    storeCreditBalance,
    ...(values.priceListId !== undefined ? { priceListId: values.priceListId } : {}),
    ...(values.metadata && Object.keys(values.metadata).length > 0 ? { metadata: values.metadata } : {})
  };
}

export function useUpdateCustomerMutation(customerId?: string, onSuccess?: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (values: CustomerFormOutput) => {
      if (!customerId) throw new Error('اختر عميلًا أولًا');
      return customersApi.update(customerId, buildCustomerPayload(values));
    },
    onSuccess: async () => {
      await invalidateCatalogDomain(queryClient, { includeCustomers: true, includeCustomerBalances: true });
      onSuccess?.();
    }
  });
}

export function useDeleteCustomerMutation(onSuccess?: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (customerId: string) => customersApi.remove(customerId),
    onSuccess: async () => {
      await invalidateCatalogDomain(queryClient, { includeCustomers: true, includeCustomerBalances: true });
      onSuccess?.();
    }
  });
}
