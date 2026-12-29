import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/shared/components/system-alert';
import { vanSalesApi, type VanVehicleStockRecord } from '../../../api/van-sales.api';
import {
  buildVehicleStockRows,
  summarizeVehicleStock,
  type VehicleStockActionChoice,
  type VehicleStockFilter,
  type VehicleStockMode,
} from './vehicle-stock-types';

export function useVehicleStockController() {
  const queryClient = useQueryClient();
  const [selectedRepId, setSelectedRepId] = useState<number | null>(null);
  const [mode, setMode] = useState<VehicleStockMode>('browse');
  const [filter, setFilter] = useState<VehicleStockFilter>('all');
  const [itemSearch, setItemSearch] = useState('');
  const [counted, setCounted] = useState<Record<number, string>>({});
  const [returnQty, setReturnQty] = useState<Record<number, string>>({});
  const [warehouseId, setWarehouseId] = useState<number | null>(null);
  const [password, setPassword] = useState('');
  const [confirmChoice, setConfirmChoice] = useState<VehicleStockActionChoice | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const clientTxIdRef = useRef<string>('');

  const { data: vehicles = [], isLoading, isError, refetch } = useQuery<VanVehicleStockRecord[]>({
    queryKey: ['van-admin-vehicle-stock'],
    queryFn: () => vanSalesApi.listVehicleStock(),
    refetchInterval: 15000,
  });

  const { data: warehouses = [], isError: warehousesError } = useQuery({
    queryKey: ['admin-warehouses'],
    queryFn: () => vanSalesApi.getAdminWarehouses(),
    staleTime: 60_000,
  });

  const selected = useMemo(
    () => vehicles.find((v) => v.repId === selectedRepId) || vehicles[0] || null,
    [vehicles, selectedRepId],
  );
  const deferred = selected?.pendingDeferredCount || null;
  const activeRepId = selected?.repId ?? null;
  const hasDeferred = Boolean(deferred);

  useEffect(() => {
    if (activeRepId === null) return;
    setMode(hasDeferred ? 'count' : 'browse');
    setFilter('all');
  }, [activeRepId, hasDeferred]);

  useEffect(() => {
    if (!warehouseId && warehouses.length > 0) {
      setWarehouseId(warehouses[0].id);
    }
  }, [warehouses, warehouseId]);

  const allRows = useMemo(
    () => (selected ? buildVehicleStockRows(selected, counted, returnQty) : []),
    [selected, counted, returnQty],
  );
  const summary = useMemo(() => summarizeVehicleStock(allRows), [allRows]);

  const visibleRows = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    return allRows.filter((row) => {
      if (filter === 'diff' && !row.hasDiff) return false;
      if (filter === 'return' && !row.hasReturn) return false;
      if (q) {
        return (
          row.productName.toLowerCase().includes(q) ||
          (row.barcode || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [allRows, filter, itemSearch]);

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['van-admin-vehicle-stock'] }),
      queryClient.invalidateQueries({ queryKey: ['van-admin-load-requisitions'] }),
      queryClient.invalidateQueries({ queryKey: ['van-admin-load-requisitions-all-stats'] }),
    ]);
  };

  const pickVehicle = (repId: number) => {
    setSelectedRepId(repId);
    setCounted({});
    setReturnQty({});
    setItemSearch('');
    setFilter('all');
    setPassword('');
    setConfirmChoice(null);
    clientTxIdRef.current = '';
  };

  const handleMatchAllToBook = () => {
    const next: Record<number, string> = {};
    for (const row of allRows) next[row.productId] = String(row.bookQty);
    setCounted(next);
  };

  const handleFillRowReturnAll = (productId: number, maxQty: number) => {
    clientTxIdRef.current = '';
    setReturnQty((prev) => ({ ...prev, [productId]: String(maxQty) }));
  };

  const handleRequestAction = (choice: VehicleStockActionChoice) => {
    if (!selected) return;
    if (deferred) {
      if (summary.hasInvalidCount) {
        toast.error('توجد قيم غير صالحة في خانات المعدود — صحّح الأرقام أولاً');
        setMode('count');
        return;
      }
      if (summary.uncountedItems > 0) {
        toast.error(`متبقي ${summary.uncountedItems} صنف بدون عدّ — عدّ كل الأصناف أو اضغط «مطابقة الكل للدفتري»`);
        setMode('count');
        return;
      }
      if (choice === 'return_part') {
        if (summary.hasInvalidReturn) {
          toast.error('توجد قيم غير صالحة في خانات الإرجاع — صحّح الأرقام أولاً');
          setMode('return');
          return;
        }
        if (summary.hasOverReturn) {
          toast.error('كمية الإرجاع لبعض الأصناف تتجاوز الرصيد المعدود فعلياً');
          setMode('return');
          return;
        }
        if (summary.totalReturnItems === 0) {
          setMode('return');
          toast.info('حدد كمية الإرجاع لصنف واحد على الأقل ثم اضغط «إرجاع محدد للمخزن»');
          return;
        }
      }
      if (choice === 'return_all') {
        const nextReturn: Record<number, string> = {};
        for (const row of allRows) nextReturn[row.productId] = String(row.countedNum ?? row.bookQty);
        setReturnQty(nextReturn);
      }
      setConfirmChoice(choice);
      return;
    }

    if (choice === 'keep') {
      setReturnQty({});
      setMode('browse');
      clientTxIdRef.current = '';
      toast.success('تم تأكيد إبقاء كامل البضاعة في العربية');
      return;
    }
    if (choice === 'return_all') {
      const nextReturn: Record<number, string> = {};
      for (const row of allRows) nextReturn[row.productId] = String(row.bookQty);
      clientTxIdRef.current = '';
      setReturnQty(nextReturn);
      setMode('return');
      setConfirmChoice('return_all');
      return;
    }
    if (summary.hasInvalidReturn) {
      toast.error('توجد قيم غير صالحة في خانات الإرجاع — صحّح الأرقام أولاً');
      setMode('return');
      return;
    }
    if (summary.hasOverReturn) {
      toast.error('كمية الإرجاع لبعض الأصناف تتجاوز الرصيد المتاح في العربية');
      setMode('return');
      return;
    }
    if (summary.totalReturnItems === 0) {
      setMode('return');
      toast.info('حدد كمية الإرجاع لصنف واحد على الأقل ثم اضغط «إرجاع محدد للمخزن»');
      return;
    }
    setConfirmChoice('return_part');
  };

  const handleConfirmExecution = async () => {
    if (!selected || !confirmChoice) return;
    if (deferred) {
      setSubmitting(true);
      try {
        const res = await vanSalesApi.resolveVehicleStockCount(selected.repId, {
          countedStock: allRows.map((row) => ({ productId: row.productId, countedQty: row.countedNum ?? 0 })),
          returnMode: confirmChoice,
          returnStock:
            confirmChoice === 'return_part'
              ? allRows.filter((row) => row.hasReturn).map((row) => ({ productId: row.productId, qty: row.returnNum }))
              : undefined,
        });
        toast.success(
          res.shortageCost > 0
            ? `تم الجرد — عجز بضاعة ${res.shortageCost} مسجل على المندوب للمراجعة`
            : 'تم اعتماد الجرد بنجاح، يمكنك التحميل الآن',
        );
        setCounted({});
        setReturnQty({});
        setConfirmChoice(null);
        await refresh();
      } catch (err: unknown) {
        toast.error((err as { message?: string })?.message || 'فشل إرسال الجرد');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!warehouseId) {
      toast.error('اختر المخزن المستلم للبضاعة أولاً');
      return;
    }
    if (!password.trim()) {
      toast.error('ادخل كلمة مرور المشرف لتأكيد الإرجاع');
      return;
    }
    const isReturnAll = confirmChoice === 'return_all';
    const items = isReturnAll
      ? []
      : allRows.map((row) => ({ productId: row.productId, qty: row.returnNum })).filter((item) => item.qty > 0);
    if (!isReturnAll && items.length === 0) {
      toast.error('لا توجد كميات صالحة للإرجاع');
      return;
    }
    if (!clientTxIdRef.current) {
      clientTxIdRef.current = `vstock-${selected.repId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    setSubmitting(true);
    try {
      const res = await vanSalesApi.returnVehicleStock(selected.repId, {
        warehouseId,
        // إرجاع الكل: السيرفر يقرأ بضاعة العربية الحالية لحظة
        // التنفيذ، مش الكميات اللي الشاشة شافتها.
        ...(isReturnAll ? { returnAll: true } : { items }),
        supervisorPassword: password,
        clientTxId: clientTxIdRef.current,
      });
      toast.success(`تم إرجاع البضاعة للمخزن بمستند ${res.docNo}`);
      for (const w of res.batchWarnings || []) {
        toast.error(
          `تنبيه تشغيلات: تم إرجاع ${w.qty} من «${w.productName}»، بينما الكمية المحولة بالتشغيلات ${w.batchMovedQty} فقط — يرجى مراجعة التشغيلات المنتهية أو الناقصة.`,
        );
      }
      setReturnQty({});
      setPassword('');
      setConfirmChoice(null);
      setMode('browse');
      clientTxIdRef.current = '';
      await refresh();
    } catch (err: unknown) {
      toast.error((err as { message?: string })?.message || 'فشل إرجاع البضاعة للمخزن');
      await refresh();
    } finally {
      setSubmitting(false);
    }
  };

  return {
    vehicles, warehouses, warehousesError, isLoading, isError, refetch,
    selected, deferred, mode,
    setMode: (next: VehicleStockMode) => { setMode(next); clientTxIdRef.current = ''; },
    filter, setFilter, itemSearch, setItemSearch,
    allRows, visibleRows, summary, warehouseId,
    setWarehouseId: (id: number) => { clientTxIdRef.current = ''; setWarehouseId(id); },
    password, setPassword, confirmChoice, setConfirmChoice, submitting,
    pickVehicle, handleMatchAllToBook, handleFillRowReturnAll,
    handleRequestAction, handleConfirmExecution,
    onCountedChange: (productId: number, val: string) => setCounted((prev) => ({ ...prev, [productId]: val })),
    onReturnQtyChange: (productId: number, val: string) => {
      clientTxIdRef.current = '';
      setReturnQty((prev) => ({ ...prev, [productId]: val }));
    },
  };
}
