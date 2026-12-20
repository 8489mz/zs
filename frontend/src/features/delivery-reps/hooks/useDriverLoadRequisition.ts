import { useMemo, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  vanSalesApi,
  type DriverWarehouse,
  type DriverAvailableProduct,
  type DriverProductStock,
  type VanLoadRequisitionRecord,
} from '../api/van-sales.api';
import { driverPortalApi } from '@/shared/api/delivery-reps.api';
import { toast } from '@/shared/components/system-alert';

import { vanOfflineDb } from '../offline/van-sales-offline.db';
import {
  VAN_LOAD_ONLINE_REQUIRED_MESSAGE,
  resolveStableVanClientTxId,
} from '../offline/van-offline-serializers';

export function useDriverLoadRequisition(selectedWarehouseFilter: string, options?: { enabled?: boolean }) {
  const isEnabled = options?.enabled ?? true;
  const queryClient = useQueryClient();
  const session = useMemo(() => driverPortalApi.getStoredSession(), []);

  const driverName = session?.rep?.fullName || session?.rep?.name || 'مندوب التوزيع الميداني';
  const vehiclePlate = session?.rep?.vehiclePlate || '';

  // 1. Fetch available warehouses (with full offline fallback)
  const warehousesQuery = useQuery<DriverWarehouse[]>({
    queryKey: ['driver-warehouses'],
    queryFn: async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const cached = await vanOfflineDb.getRequisitionCatalog();
        if (cached?.warehouses?.length) return cached.warehouses;
      }
      try {
        const live = await vanSalesApi.getWarehouses();
        if (Array.isArray(live) && live.length > 0) {
          const cached = await vanOfflineDb.getRequisitionCatalog();
          void vanOfflineDb.saveRequisitionCatalog(live, cached?.products || []);
        }
        return live;
      } catch (err: any) {
        if (err?.status === 401) {
          driverPortalApi.logout();
          toast.error('انتهت صلاحية الجلسة، يرجى تسجيل الدخول مجدداً');
          window.location.href = '/van-sales';
        }
        const cached = await vanOfflineDb.getRequisitionCatalog();
        if (cached?.warehouses?.length) return cached.warehouses;
        throw err;
      }
    },
    enabled: isEnabled,
    networkMode: 'always',
    staleTime: 60_000,
  });

  // 2. Fetch available products & stocks (with full offline catalog fallback)
  const availableProductsQuery = useQuery<DriverAvailableProduct[]>({
    queryKey: ['driver-available-products', selectedWarehouseFilter],
    queryFn: async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const cached = await vanOfflineDb.getRequisitionCatalog();
        if (cached?.products?.length) {
          if (!selectedWarehouseFilter || selectedWarehouseFilter === 'all') {
            return cached.products;
          }
          return cached.products.filter((p) =>
            p.warehouseStocks?.some((w) => String(w.warehouseId) === String(selectedWarehouseFilter) && w.qty > 0)
          );
        }
      }
      try {
        const live = await vanSalesApi.getAvailableProducts(selectedWarehouseFilter);
        if (Array.isArray(live) && live.length > 0) {
          const cached = await vanOfflineDb.getRequisitionCatalog();
          void vanOfflineDb.saveRequisitionCatalog(cached?.warehouses || [], live);
        }
        return live;
      } catch (err: any) {
        if (err?.status === 401) {
          driverPortalApi.logout();
          toast.error('انتهت صلاحية الجلسة، يرجى تسجيل الدخول مجدداً');
          window.location.href = '/van-sales';
        }
        const cached = await vanOfflineDb.getRequisitionCatalog();
        if (cached?.products?.length) {
          return cached.products;
        }
        throw err;
      }
    },
    enabled: isEnabled,
    networkMode: 'always',
    staleTime: 30_000,
  });

  // 3. Fetch driver's requisitions to monitor status and pending loads
  const myRequisitionsQuery = useQuery<VanLoadRequisitionRecord[]>({
    queryKey: ['driver-my-requisitions'],
    queryFn: () => vanSalesApi.listMyRequisitions(),
    enabled: isEnabled,
    staleTime: 10_000,
  });

  const pendingRequisition = useMemo(() => {
    return (myRequisitionsQuery.data || []).find((r) => r.status === 'pending') || null;
  }, [myRequisitionsQuery.data]);

  // 4. Cancel Requisition Mutation (driver withdrawing their own pending request)
  const cancelMutation = useMutation({
    mutationFn: (requisitionId: number) => vanSalesApi.cancelMyRequisition(requisitionId),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['driver-my-requisitions'] });
      toast.success(`تم إلغاء طلب إذن التحميل #${res.docNo} واسترجاع الأصناف بنجاح`);
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل إلغاء طلب إذن التحميل');
    },
  });

  // 5. Submit Requisition Mutation — week-1 lock: online-only,
  // never queued offline. The stable clientTxId makes a retry of
  // the same request after a lost response deduplicate server-side.
  const loadTxRef = useRef<{ fingerprint: string; clientTxId: string } | null>(null);
  const submitMutation = useMutation({
    mutationFn: async (payload: {
      sourceWarehouseId?: number;
      items: { productId: number; qty: number; sourceWarehouseId?: number; sourceWarehouseName?: string }[];
      notes?: string;
      clientTxId?: string;
    }) => {
      const stable = resolveStableVanClientTxId(
        loadTxRef.current,
        JSON.stringify({ ...payload, clientTxId: undefined }),
      );
      loadTxRef.current = stable.next;
      const body = { ...payload, clientTxId: payload.clientTxId || stable.clientTxId };
      const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
      if (isOffline) {
        throw new Error(VAN_LOAD_ONLINE_REQUIRED_MESSAGE);
      }
      try {
        const res = await vanSalesApi.submitLoadRequisition(body);
        loadTxRef.current = null;
        return res;
      } catch (err: any) {
        if (!navigator.onLine || err?.status === 0 || err?.message?.includes('fetch') || err?.message?.includes('network')) {
          throw new Error(VAN_LOAD_ONLINE_REQUIRED_MESSAGE);
        }
        throw err;
      }
    },
    onSuccess: (res: any) => {
      queryClient.invalidateQueries({ queryKey: ['driver-my-requisitions'] });
      queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] });
      if (res?.isOffline) {
        toast.success(`تم حفظ طلب إذن التحميل #${res.docNo} محلياً (سيتم إرساله للمشرف تلقائياً فور عودة الاتصال)`);
      } else {
        toast.success(`تم إرسال طلب إذن التحميل #${res.docNo} للمشرف بنجاح!`);
      }
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل إرسال طلب إذن التحميل');
    },
  });

  return {
    session,
    driverName,
    vehiclePlate,
    warehouses: warehousesQuery.data || [],
    isLoadingWarehouses: warehousesQuery.isLoading,
    availableProducts: availableProductsQuery.data || [],
    isLoadingProducts: availableProductsQuery.isLoading,
    myRequisitions: myRequisitionsQuery.data || [],
    isLoadingMyRequisitions: myRequisitionsQuery.isLoading,
    pendingRequisition,
    cancelRequisition: cancelMutation.mutateAsync,
    isCancellingRequisition: cancelMutation.isPending,
    submitRequisition: submitMutation.mutateAsync,
    isSubmitting: submitMutation.isPending,
  };
}

export type { DriverWarehouse, DriverAvailableProduct, DriverProductStock, VanLoadRequisitionRecord };
