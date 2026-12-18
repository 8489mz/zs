import {useEffect, useState, type Dispatch, type SetStateAction} from 'react';
import { toast } from '@/shared/components/system-alert';
import type { DriverAvailableProduct, VanLoadRequisitionRecord } from '../../api/van-sales.api';
import type { AdminReviewLine } from './van-load-requisitions-admin-types';

export interface UseAdminRequisitionReviewSetters {
  setSelectedReq: Dispatch<SetStateAction<VanLoadRequisitionRecord | null>>;
  setSelectedSourceWarehouseId: Dispatch<SetStateAction<number | null>>;
  setAdminNotes: Dispatch<SetStateAction<string>>;
  setIsAddProductOpen: Dispatch<SetStateAction<boolean>>;
  setProductSearch: Dispatch<SetStateAction<string>>;
}

export function useAdminRequisitionReview(
  warehouseProducts: DriverAvailableProduct[],
  setters: UseAdminRequisitionReviewSetters,
) {
  const {
    setSelectedReq,
    setSelectedSourceWarehouseId,
    setAdminNotes,
    setIsAddProductOpen,
    setProductSearch,
  } = setters;
  const [reviewLines, setReviewLines] = useState<AdminReviewLine[]>([]);

  // Sync real-time warehouse available quantities and packaging info
  useEffect(() => {
    if (!warehouseProducts || warehouseProducts.length === 0) return;
    setReviewLines((prev) =>
      prev.map((line) => {
        const found = warehouseProducts.find((p) => p.id === line.productId);
        if (found) {
          const mult = found.packagingUnit?.multiplier || 1;
          const pkg = found.packagingUnit && mult > 1 ? found.packagingUnit : line.packagingUnit;
          let appCartons = line.approvedCartons;
          let appPieces = line.approvedPieces;
          if (pkg && mult > 1 && (appCartons === undefined || appPieces === undefined)) {
            appCartons = Math.floor(line.approvedQty / mult);
            appPieces = line.approvedQty - appCartons * mult;
          }
          return {
            ...line,
            warehouseAvailQty: found.availableQty ?? found.totalStock,
            onHandQty: found.onHandQty ?? found.totalStock,
            reservedQty: found.reservedQty ?? 0,
            reservedHolds: found.reservedHolds ?? line.reservedHolds ?? [],
            warehouseStocks: found.warehouseStocks,
            unit: found.unit || line.unit,
            isWeight: found.isWeight ?? line.isWeight,
            packagingUnit: pkg,
            approvedCartons: appCartons,
            approvedPieces: appPieces,
          };
        }
        return line;
      }),
    );
  }, [warehouseProducts]);

  const openReviewModal = (req: VanLoadRequisitionRecord) => {
    setSelectedReq(req);
    setSelectedSourceWarehouseId(req.sourceWarehouseId ? Number(req.sourceWarehouseId) : null);
    setAdminNotes(req.notes || '');
    setIsAddProductOpen(false);
    setProductSearch('');
    const items = (req.approvedItems && req.approvedItems.length > 0 ? req.approvedItems : req.requestedItems) || [];
    // INV-VAN-LOAD-REQUISITION-REJECTED-APPROVED-QTY-ZERO: the backend
    // seeds approved_items from the requested items at submit and
    // reject never clears them, so a rejected requisition arrives here
    // with approvedItems == requested items — and the preview rendered
    // that requested qty as approved ("المعتمد للصرف: 1 كرتونة",
    // footer "1 وحدة"). A rejected requisition approves nothing, so
    // every review line shows approved 0 (qty, cartons, pieces and
    // the approved packing text, which describes the approved qty).
    // Pending is untouched: approvedQty stays the supervisor's
    // editable draft. Dispatched keeps the real approved qty. The
    // stored approved_items are left as-is (audit record); only the
    // preview zeroes the display.
    const isRejected = req.status === 'rejected';
    const lines: AdminReviewLine[] = items.map((it: any) => {
      const orig = (req.requestedItems || []).find((r) => r.productId === it.productId);
      const mult = it.cartonMultiplier || orig?.cartonMultiplier || it.packagingUnit?.multiplier || orig?.packagingUnit?.multiplier || 1;
      const pkgName = it.packagingUnitName || orig?.packagingUnitName || it.packagingUnit?.name || orig?.packagingUnit?.name;
      const packagingUnit = pkgName && mult > 1 ? { name: pkgName, multiplier: mult } : undefined;
      const unit = it.unitName || orig?.unitName || it.unit || orig?.unit || 'قطعة';
      const isWeight = it.isWeight ?? orig?.isWeight ?? false;

      const appQty = Number(it.qty ?? 0);
      let appCartons = it.cartons;
      let appPieces = it.pieces;
      if (packagingUnit && mult > 1) {
        if (appCartons === undefined) appCartons = Math.floor(appQty / mult);
        if (appPieces === undefined) appPieces = appQty - appCartons * mult;
      }

      const reqQty = orig ? Number(orig.qty) : 0;
      let reqCartons = orig?.cartons;
      let reqPieces = orig?.pieces;
      if (packagingUnit && mult > 1 && orig) {
        if (reqCartons === undefined) reqCartons = Math.floor(reqQty / mult);
        if (reqPieces === undefined) reqPieces = reqQty - reqCartons * mult;
      }

      return {
        productId: it.productId,
        productName: it.productName || orig?.productName || 'صنف',
        barcode: it.barcode || orig?.barcode || '',
        unit,
        isWeight,
        packagingUnit,
        requestedQty: reqQty,
        requestedCartons: reqCartons,
        requestedPieces: reqPieces,
        requestedPackingText: orig?.packingText || it.packingText,
        approvedQty: isRejected ? 0 : appQty,
        approvedCartons: isRejected ? 0 : appCartons,
        approvedPieces: isRejected ? 0 : appPieces,
        packingText: isRejected ? undefined : it.packingText,
        warehouseAvailQty: it.warehouseAvailQty ?? orig?.warehouseAvailQty ?? 0,
        onHandQty: it.onHandQty ?? orig?.onHandQty ?? 0,
        reservedQty: it.reservedQty ?? orig?.reservedQty ?? 0,
        reservedHolds: it.reservedHolds ?? orig?.reservedHolds ?? [],
      };
    });
    setReviewLines(lines);
  };

  const handleUpdateLineApprovedQty = (productId: number, newQty: number) => {
    setReviewLines((prev) =>
      prev.map((l) => {
        if (l.productId !== productId) return l;
        // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: the approved qty never
        // passes what the source warehouse can load — avail 0 means
        // unknown here, so the server gate stays the authority. A
        // rep-requested line also never approves past the requested
        // qty; supervisor-added lines (requestedQty 0) are exempt.
        const avail = l.warehouseAvailQty > 0 ? l.warehouseAvailQty : Number.POSITIVE_INFINITY;
        const requestedCap = l.requestedQty > 0 ? l.requestedQty : Number.POSITIVE_INFINITY;
        const safe = Math.min(avail, requestedCap, Math.max(0, newQty));
        const mult = l.packagingUnit?.multiplier || 1;
        let c = l.approvedCartons;
        let p = l.approvedPieces;
        if (l.packagingUnit && mult > 1) {
          c = Math.floor(safe / mult);
          p = safe - c * mult;
        }
        return { ...l, approvedQty: safe, approvedCartons: c, approvedPieces: p };
      }),
    );
  };

  const handleUpdateLineCartonsPieces = (productId: number, cartons: number, pieces: number) => {
    setReviewLines((prev) =>
      prev.map((l) => {
        if (l.productId !== productId) return l;
        const mult = l.packagingUnit?.multiplier || 1;
        // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: clamp the approved total
        // to the available qty, keeping the carton/piece split.
        const avail = l.warehouseAvailQty > 0 ? l.warehouseAvailQty : Number.POSITIVE_INFINITY;
        const requestedCap = l.requestedQty > 0 ? l.requestedQty : Number.POSITIVE_INFINITY;
        const total = Math.min(avail, requestedCap, Math.max(0, cartons) * mult + Math.max(0, pieces));
        const safeC = mult > 1 ? Math.floor(total / mult) : Math.max(0, cartons);
        const safeP = mult > 1 ? total - safeC * mult : Math.max(0, pieces);
        return {
          ...l,
          approvedCartons: safeC,
          approvedPieces: safeP,
          approvedQty: total,
        };
      }),
    );
  };

  const handleRemoveReviewLine = (productId: number) => {
    setReviewLines((prev) => prev.filter((l) => l.productId !== productId));
    toast.info('تم استبعاد الصنف من إذن التحميل');
  };

  const handleAddProductToReview = (prod: DriverAvailableProduct) => {
    setReviewLines((prev) => {
      const existing = prev.find((l) => l.productId === prod.id);
      if (existing) {
        const mult = existing.packagingUnit?.multiplier || 1;
        const inc = mult > 1 ? mult : 1;
        // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: adding one more unit
        // never passes what the source warehouse can load.
        const avail = existing.warehouseAvailQty > 0 ? existing.warehouseAvailQty : Number.POSITIVE_INFINITY;
        const requestedCap = existing.requestedQty > 0 ? existing.requestedQty : Number.POSITIVE_INFINITY;
        const newQty = Math.min(avail, requestedCap, existing.approvedQty + inc);
        const newCartons = mult > 1 ? Math.floor(newQty / mult) : (existing.approvedCartons || 0);
        return prev.map((l) =>
          l.productId === prod.id
            ? { ...l, approvedQty: newQty, approvedCartons: newCartons, approvedPieces: mult > 1 ? newQty - newCartons * mult : l.approvedPieces }
            : l,
        );
      }
      const mult = prod.packagingUnit?.multiplier || 1;
      const initialQty = mult > 1 ? mult : 1;
      return [
        ...prev,
        {
          productId: prod.id,
          productName: prod.name,
          barcode: prod.barcode || '',
          unit: prod.unit || 'قطعة',
          isWeight: prod.isWeight,
          packagingUnit: prod.packagingUnit && mult > 1 ? prod.packagingUnit : undefined,
          requestedQty: 0,
          requestedCartons: 0,
          requestedPieces: 0,
          approvedQty: initialQty,
          approvedCartons: mult > 1 ? 1 : 0,
          approvedPieces: 0,
          warehouseAvailQty: prod.availableQty ?? prod.totalStock,
        },
      ];
    });
    setIsAddProductOpen(false);
    setProductSearch('');
    toast.success(`تمت إضافة الصنف "${prod.name}" بنجاح`);
  };

  // INV-VAN-LOAD-REVIEW-PAYLOAD-MINIMAL: the review payload carries
  // ONLY productId + qty per item — the exact shape ReviewRequisitionDto
  // declares. The review lines carry display fields (productName,
  // barcode, cartons, pieces, cartonMultiplier, packagingUnitName,
  // unitName, isWeight, packingText) the global validation pipe
  // rejects (live emad trial 2026-12-03: the first approve + dispatch
  // of REQ-261203-0001 failed with "الحقل approvedItems > productName
  // غير مسموح إرساله"). Display fields stay in the review lines for
  // the modal UI; they never enter the payload. The service stores the
  // approved items verbatim and reads only productId/qty, and the
  // read path re-enriches them server-side.
  const formatReviewLinesForPayload = (lines: AdminReviewLine[]) => {
    return lines.map((l) => ({
      productId: l.productId,
      qty: l.approvedQty,
    }));
  };

  return {
    reviewLines,
    openReviewModal,
    handleUpdateLineApprovedQty,
    handleUpdateLineCartonsPieces,
    handleRemoveReviewLine,
    handleAddProductToReview,
    formatReviewLinesForPayload,
  };
}
