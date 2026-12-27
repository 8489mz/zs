import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { invalidateSalesDomain } from '@/app/query-invalidation';
import { posApi } from '@/features/pos/api/pos.api';
import { buildPosSalePayload, buildLegacyPosSalePayload, hasPosAccountExcess, type CreatePosSaleInput } from '@/features/pos/contracts';
import { deductCatalogStockInStorage } from '@/features/pos/lib/pos-catalog-storage';
import { enqueueOfflineSaleDurable, APP_NETWORK_STATE_EVENT } from '@/features/pos/lib/pos-offline-sync';
import { isFastOfflineMode } from '@/lib/network-circuit-breaker';
import {
  isCloudBrowserWanOffline,
  isCloudSaasOfflineEligible,
  isElectronOrSelfContainedDesktop,
} from '@/lib/runtime-environment';
import { useAuthStore } from '@/stores/auth-store';
import {
  createStableIdempotencyKeyStore,
  mayReleaseIdempotencyKeyOnError,
  type StableIdempotencyKeyStore,
} from '@/lib/idempotency';
import { exactBaseQty } from '@/shared/utils/unit-base-qty';

/**
 * Axis3 POS action fingerprint: the sale-defining payload only.
 * managerPin (added on a retry after a discount refusal),
 * tenderedAmount (cashier recounts the cash) and guestCheckPrintedAt
 * (a print timestamp) do not change WHAT is sold, so they must not
 * rotate the key — rotating there would let a retry of an already
 * committed sale post a second invoice. Any real data change
 * (items, amounts, payments, customer, terms) renews the key.
 */
export function posSaleIdempotencyFingerprint(payload: Record<string, unknown>): string {
  const { managerPin: _managerPin, tenderedAmount: _tenderedAmount, guestCheckPrintedAt: _guestCheckPrintedAt, ...saleDefining } = payload;
  return JSON.stringify(saleDefining);
}

export function isNetworkOrOfflineError(error: unknown): boolean {
  // Constitutional Boundary: Electron / Portable Desktop talks to a local/LAN PostgreSQL backend
  // even when `navigator.onLine === false`. Never divert desktop operations into a browser offline queue.
  if (isElectronOrSelfContainedDesktop()) {
    return false;
  }

  if (!error) {
    return isCloudBrowserWanOffline();
  }

  const err = error as { status?: number; code?: string; name?: string; message?: string };
  if (
    typeof err.status === 'number' &&
    err.status >= 400 &&
    err.status !== 408 &&
    err.status !== 502 &&
    err.status !== 503 &&
    err.status !== 504
  ) {
    return false;
  }

  if (isCloudBrowserWanOffline()) {
    return true;
  }

  if (err.status === 0 || err.status === 408 || err.status === 502 || err.status === 503 || err.status === 504) {
    return true;
  }

  if (
    err.code === 'network_error' ||
    err.code === 'timeout' ||
    err.code === 'ECONNREFUSED' ||
    err.code === 'ENOTFOUND' ||
    err.code === 'ETIMEDOUT'
  ) {
    return true;
  }

  if (
    err.name === 'TypeError' ||
    err.name === 'NetworkError' ||
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError')
  ) {
    return true;
  }

  const message = String(err.message || '').toLowerCase();
  if (
    message.includes('fetch') ||
    message.includes('network') ||
    message.includes('failed to fetch') ||
    message.includes('offline') ||
    message.includes('timeout') ||
    message.includes('تعذر الاتصال') ||
    message.includes('فشل الاتصال') ||
    message.includes('الشبكة') ||
    message.includes('انتهت مهلة')
  ) {
    return true;
  }

  return false;
}

export function usePosSaleMutation() {
  const queryClient = useQueryClient();
  const isInFlightRef = useRef(false);
  // Axis3: ONE stable key per checkout action. The old code minted a
  // fresh randomUUID on every mutation call, so a cashier retry after
  // a timeout/5xx (response lost, sale maybe committed) posted a
  // SECOND invoice. Now: double-click/retry of the same sale data
  // reuses the key (server replays the committed sale), success or a
  // definite 4xx refusal retires it, and changed sale data renews it.
  // The backend route stays ungated — old Electron copies in the
  // field send no key and the cashier is never blocked.
  const idempotencyStoreRef = useRef<StableIdempotencyKeyStore | null>(null);
  if (!idempotencyStoreRef.current) {
    idempotencyStoreRef.current = createStableIdempotencyKeyStore();
  }

  return useMutation({
    mutationFn: async (input: CreatePosSaleInput) => {
      if (isInFlightRef.current) throw new Error('Sale already in progress');
      isInFlightRef.current = true;
      try {
        const payload = buildPosSalePayload(input);
        const legacyPayload = buildLegacyPosSalePayload(input);
        const idempotencyStore = idempotencyStoreRef.current!;
        const idempotencyKey = idempotencyStore.getKey(
          'pos:create-sale',
          posSaleIdempotencyFingerprint(payload as Record<string, unknown>),
        );
        const attemptTimestamp = new Date().toISOString();

        // 0ms Fast-Offline Circuit-Breaker Path (Cloud SaaS ONLY): when the browser is offline
        // or the ISP WAN circuit breaker is open, save locally immediately without making the cashier wait.
        // In Electron / Portable Desktop, ALWAYS execute directly against the local PostgreSQL backend.
        if (isCloudSaasOfflineEligible() && isFastOfflineMode()) {
          if (hasPosAccountExcess(input)) {
            throw new Error('ترحيل الزيادة لحساب العميل يحتاج اتصالًا بالسيرفر — لا يُحفظ في قائمة البيع غير المتصل. ردّ الباقي نقدًا أو انتظر عودة الاتصال.');
          }
          const offlineSale = await enqueueOfflineSaleDurable(input, idempotencyKey, attemptTimestamp);
          // The offline queue now owns this key as the sale id; the
          // next checkout is a new action and gets a fresh key.
          idempotencyStore.clear('pos:create-sale');
          return {
            id: offlineSale.id,
            docNo: (offlineSale.payload as unknown as { docNo?: string })?.docNo || offlineSale.id,
            offline: true,
            ...input,
          };
        }

        try {
          const created = await posApi.createSale(payload, legacyPayload, { 'x-idempotency-key': idempotencyKey });
          idempotencyStore.clear('pos:create-sale');
          return created;
        } catch (error: unknown) {
          if (isCloudSaasOfflineEligible() && isNetworkOrOfflineError(error) && hasPosAccountExcess(input)) {
            throw new Error('ترحيل الزيادة لحساب العميل يحتاج اتصالًا بالسيرفر — لا يُحفظ في قائمة البيع غير المتصل. ردّ الباقي نقدًا أو انتظر عودة الاتصال.');
          }
          if (isCloudSaasOfflineEligible() && isNetworkOrOfflineError(error)) {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent(APP_NETWORK_STATE_EVENT, { detail: { online: false } }));
            }
            const offlineSale = await enqueueOfflineSaleDurable(input, idempotencyKey, attemptTimestamp);
            idempotencyStore.clear('pos:create-sale');
            return {
              id: offlineSale.id,
              docNo: (offlineSale.payload as unknown as { docNo?: string })?.docNo || offlineSale.id,
              offline: true,
              ...input,
            };
          }
          // Definite 4xx refusal: nothing committed under this key,
          // so the corrected sale must not replay the stored failure.
          // Network/timeout/5xx/409 keep the key for the retry.
          if (mayReleaseIdempotencyKeyOnError(error)) {
            idempotencyStore.clear('pos:create-sale');
          }
          throw error;
        }
      } finally {
        isInFlightRef.current = false;
      }
    },
    onSuccess: (result, input) => {
      const isOffline = Boolean(result && typeof result === 'object' && (result as { offline?: boolean }).offline);

      // Optimistically deduct sold base quantities in both React Query RAM cache AND
      // IndexedDB persistent catalog so offline search/reload reflects accurate shelf stock.
      if (input?.cart?.length) {
        const soldByProduct = new Map<string, number>();
        for (const item of input.cart) {
          const pid = String(item.productId || '').trim();
          const baseQty = exactBaseQty(Number(item.qty || 0), Math.max(0.0001, Number(item.unitMultiplier) || 1));
          if (pid && baseQty > 0) {
            soldByProduct.set(pid, (soldByProduct.get(pid) || 0) + baseQty);
          }
        }
        if (soldByProduct.size > 0) {
          const applyOptimisticStock = (list: Array<Record<string, unknown>>) =>
            list.map((p) => {
              const delta = soldByProduct.get(String(p?.id ?? ''));
              if (!delta || typeof p?.stock !== 'number') return p;
              return { ...p, stock: Number((p.stock - delta).toFixed(4)) };
            });
          queryClient.setQueriesData({ queryKey: ['products', 'pos'] }, (old: unknown) => {
            if (Array.isArray(old)) return applyOptimisticStock(old as Array<Record<string, unknown>>);
            if (old && typeof old === 'object' && Array.isArray((old as { products?: unknown[] }).products)) {
              const typed = old as { products: Array<Record<string, unknown>> };
              return { ...typed, products: applyOptimisticStock(typed.products) };
            }
            return old;
          });

          const activeTenantId = String(
            useAuthStore.getState().user?.tenantId || useAuthStore.getState().tenant?.id || '',
          ).trim();
          const idbDeductions = Array.from(soldByProduct.entries()).map(([productId, baseQty]) => ({
            productId,
            baseQty,
          }));
          void deductCatalogStockInStorage(idbDeductions, activeTenantId || undefined);
        }
      }

      if (isOffline) {
        return;
      }

      const saleId = (result && typeof result === 'object' && 'id' in result)
        ? String((result as { id?: string | number }).id || '')
        : '';

      // Defer background invalidation by 180ms so t=0ms receipt HTML dispatch to the
      // local printer bridge / Electron spooler and cart reset run with zero main-thread
      // JSON-parse or TCP pool contention.
      setTimeout(() => {
        void invalidateSalesDomain(queryClient, { saleId, includeDashboard: true }).catch((error) => {
          console.error('Failed to refresh sales data after POS checkout:', error);
        });
      }, 180);
    },
  });
}
