import { useMutation, useQueryClient } from '@tanstack/react-query';
import { invalidateCatalogDomain } from '@/app/query-invalidation';
import { customersApi } from '@/features/customers/api/customers.api';
import type { CustomerCreateResponse } from '@/shared/api/customers.api';
import type { CustomerFormOutput } from '@/features/customers/schemas/customer.schema';
import { toast } from '@/shared/components/system-alert';

export type CustomerFormValues = CustomerFormOutput;

/**
 * INV-CUSTOMER-CODE-HONORED-ON-CREATE (supervisor-sweep bug 7): the create
 * call used to send only the scalar fields, so the Distribution values
 * typed in the form (route, rep, shop code) never reached the server on
 * create — the typed shop code was silently dropped and the customer was
 * saved under the generated C-<id>. The payload now carries the form's
 * metadata, so the typed code is stored on the customer record; the
 * route-schedule write after create is still what applies route/rep to
 * the routes table.
 */
export function buildCreateCustomerPayload(values: CustomerFormValues) {
  return {
    name: values.name,
    phone: values.phone || '',
    address: values.address || '',
    balance: Number(values.balance || 0),
    type: values.type,
    creditLimit: Number(values.creditLimit || 0),
    creditUnlimited: Boolean(values.creditUnlimited),
    storeCreditBalance: 0,
    ...(values.metadata && Object.keys(values.metadata).length > 0 ? { metadata: values.metadata } : {}),
  };
}

export function useCreateCustomerMutation(onSuccess?: (data: CustomerCreateResponse) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (values: CustomerFormValues) => customersApi.create(buildCreateCustomerPayload(values)),
    onSuccess: async (data) => {
      // INV-DUPLICATE-PHONE-WARN: the save already succeeded (warn but
      // allow). The create dialog closes on success, so the warning must
      // fire here, synchronously on the mutation result — an inline box
      // in the form would unmount unseen with the dialog.
      if (data?.phoneWarning?.message) toast.warning(data.phoneWarning.message);
      await invalidateCatalogDomain(queryClient, { includeCustomers: true, includeCustomerBalances: true });
      onSuccess?.(data);
    }
  });
}
