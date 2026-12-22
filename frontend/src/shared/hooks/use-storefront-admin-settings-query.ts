import { useQuery } from '@tanstack/react-query';
import { storefrontApi } from '@/features/storefront/api/storefront.api';

export function useStorefrontAdminSettingsQuery(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['storefront-admin-settings'],
    queryFn: storefrontApi.getSettings,
    enabled: options?.enabled ?? true,
  });
}

// Prompt 9 SA13: signed table-QR urls come from the staff-only route;
// the print dialog must never mint a tokenless QR locally.
export function useTablesQrQuery(slug: string, from: number, to: number, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['storefront-tables-qr', slug, from, to],
    queryFn: () => storefrontApi.getTablesQr(slug, from, to),
    enabled: (options?.enabled ?? true) && Boolean(slug),
  });
}
