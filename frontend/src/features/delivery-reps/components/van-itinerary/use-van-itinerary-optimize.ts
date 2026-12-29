// Route-optimization hook for the van itinerary tab — pure move from VanItineraryTab.tsx (slice H-optimize).
// Owns the TSP optimization state, handleRunRouteOptimization and handleApplyOptimalRoute.

import { useState } from 'react';
import {
  vanSalesApi,
  type VanCustomerItineraryItem,
  type RouteOptimizationResult,
} from '@/features/delivery-reps/api/van-sales.api';
import { toast } from '@/shared/components/system-alert';

interface UseVanItineraryOptimizeParams {
  filtered: VanCustomerItineraryItem[];
  setCustomCustomerOrder: (order: Record<string, number[]>) => void;
  onRefreshItinerary: () => void;
}

/** Remaining (pending) customers are the only ones whose order can still change. */
export function routeOptimizeTargets<T extends { visitStatus: string }>(filtered: T[]): T[] {
  return filtered.filter((c) => c.visitStatus === 'pending');
}

export function routeOptimizeBlockMessage(filtered: { visitStatus: string }[]): string | null {
  const pending = routeOptimizeTargets(filtered).length;
  if (pending >= 2) return null;
  if (pending === 1) return 'يتبقى عميل واحد فقط غير مزار — لا يتطلب خط السير إعادة ترتيب.';
  return 'تمت زيارة جميع عملاء خط السير بالكامل.';
}

export function useVanItineraryOptimize({ filtered, setCustomCustomerOrder, onRefreshItinerary }: UseVanItineraryOptimizeParams) {
  // Dynamic Route Optimization (TSP)
  const [isOptimizeModalOpen, setIsOptimizeModalOpen] = useState(false);
  const [isOptimizingRoute, setIsOptimizingRoute] = useState(false);
  const [routeOptimizationResult, setRouteOptimizationResult] = useState<RouteOptimizationResult | null>(null);

  const handleRunRouteOptimization = async () => {
    const custsToOptimize = routeOptimizeTargets(filtered);
    const blockMessage = routeOptimizeBlockMessage(filtered);
    if (blockMessage) {
      toast.info(blockMessage);
      return;
    }

    setIsOptimizingRoute(true);

    const executeOpt = async (startCoords?: { lat: number; lng: number }) => {
      try {
        const res = await vanSalesApi.optimizeDriverRoute({
          customerIds: custsToOptimize.map((c) => c.customerId),
          startLat: startCoords?.lat,
          startLng: startCoords?.lng,
          persistSequence: false,
        });

        if (res && res.stats) {
          setRouteOptimizationResult(res);
          setIsOptimizeModalOpen(true);
        } else {
          toast.error('لم يتمكن محرك المسارات من احتساب الترتيب الأمثل');
        }
      } catch (err: any) {
        toast.error(err?.message || 'حدث خطأ أثناء تحسين المسار');
      } finally {
        setIsOptimizingRoute(false);
      }
    };

    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          executeOpt({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        },
        () => {
          executeOpt();
        },
        { timeout: 3500 },
      );
    } else {
      executeOpt();
    }
  };

  const handleApplyOptimalRoute = async () => {
    if (!routeOptimizationResult) return;
    try {
      setIsOptimizingRoute(true);
      const custIds = routeOptimizationResult.orderedStops.map((s) => s.id);
      await vanSalesApi.optimizeDriverRoute({
        customerIds: custIds,
        persistSequence: true,
      });

      const newCustOrderMap: Record<string, number[]> = {};
      for (const stop of routeOptimizationResult.orderedStops) {
        const dName = (stop.district || (stop as any).route || 'المنطقة العامة').trim();
        if (!newCustOrderMap[dName]) newCustOrderMap[dName] = [];
        newCustOrderMap[dName].push(stop.id);
      }

      setCustomCustomerOrder(newCustOrderMap);
      try {
        localStorage.setItem('zs_van_customer_order', JSON.stringify(newCustOrderMap));
      } catch {}

      toast.success(
        `تم اعتماد المسار الأمثل! توفير ${routeOptimizationResult.stats.savedDistanceKm} كم (${routeOptimizationResult.stats.savingsPercent}%)`,
      );
      setIsOptimizeModalOpen(false);
      onRefreshItinerary();
    } catch (err: any) {
      toast.error(err?.message || 'فشل حفظ الترتيب الأمثل');
    } finally {
      setIsOptimizingRoute(false);
    }
  };

  return {
    isOptimizeModalOpen,
    setIsOptimizeModalOpen,
    isOptimizingRoute,
    routeOptimizationResult,
    handleRunRouteOptimization,
    handleApplyOptimalRoute,
  };
}
