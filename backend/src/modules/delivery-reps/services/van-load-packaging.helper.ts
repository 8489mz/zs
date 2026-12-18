import { AppError } from '../../../common/errors/app-error';
import {
  baseUnitOf,
  collectPackagingUnits,
  convertToBase,
  deriveCartonBreakdown,
  fetchProductUnitsByProduct,
  isWeightUnitName,
  pickDefaultPackagingUnit,
  type PackagingUnit,
} from '../../../common/utils/packaging-units.util';
import { normalizeSaleUnitName } from '../../../common/utils/sale-unit-multiplier.engine';

/* Van load packaging normalization (Package 3 slice E, P1-24),
 * extracted from van-requisitions.service.ts so the service stays
 * under the file-size cap; the service calls it on submit and on
 * supervisor review, before availability reads qty and before any
 * requested/approved JSON is stored.
 */

/**
 * P1-24: cartons/pieces are validated against the SERVER's
 * product_units rows, never trusted from the payload. The pack
 * level is resolved by packagingUnitName / cartonMultiplier claim
 * against the stored levels (an unmatched claim fails closed);
 * a cartons+pieces breakdown must reproduce qty exactly
 * (cartons x multiplier + pieces), or qty is derived from it
 * when the client sent no qty; packingText / unitName / isWeight
 * / cartonMultiplier are recomputed server-side and overwrite
 * whatever the client sent, so the supervisor reviews server
 * numbers. Source-warehouse validation stays where it was — this
 * only normalizes the packaging claim.
 */
export async function normalizeLoadItems<T extends Record<string, any>>(
  db: any,
  tenantId: string,
  items: T[],
): Promise<T[]> {
  const productIds = items.map((it) => Number(it.productId)).filter((id) => id > 0);
  const unitsByProduct = await fetchProductUnitsByProduct(db, tenantId, productIds);
  return items.map((item) => {
    const pid = Number(item.productId);
    const rows = unitsByProduct.get(pid) || [];
    const base = baseUnitOf(rows);
    const packUnits = collectPackagingUnits(rows);
    const hasBreakdown = item.cartons !== undefined || item.pieces !== undefined;
    const claimedName = normalizeSaleUnitName(item.packagingUnitName);
    const claimedMultiplier =
      item.cartonMultiplier !== undefined && item.cartonMultiplier !== null ? Number(item.cartonMultiplier) : undefined;

    let packUnit: PackagingUnit | undefined;
    if (claimedName) {
      packUnit = packUnits.find((u) => normalizeSaleUnitName(u.name) === claimedName);
      if (!packUnit) {
        throw new AppError(
          `وحدة التعبئة "${item.packagingUnitName}" غير معرفة للصنف رقم #${pid}`,
          'UNKNOWN_PACKAGING_UNIT',
          400,
        );
      }
    }
    if (claimedMultiplier !== undefined) {
      if (!Number.isFinite(claimedMultiplier) || claimedMultiplier <= 1) {
        throw new AppError(
          `معامل كرتونة غير صالح للصنف رقم #${pid}: ${item.cartonMultiplier}`,
          'INVALID_CARTON_MULTIPLIER',
          400,
        );
      }
      const byMultiplier = packUnits.filter((u) => u.multiplier === claimedMultiplier);
      if (packUnit && packUnit.multiplier !== claimedMultiplier) {
        throw new AppError(
          `وحدة التعبئة "${packUnit.name}" معاملها ${packUnit.multiplier} لا ${claimedMultiplier} للصنف رقم #${pid}`,
          'PACKAGING_UNIT_MISMATCH',
          400,
        );
      }
      if (!packUnit) {
        if (byMultiplier.length !== 1) {
          throw new AppError(
            `لا توجد وحدة تعبئة بمعامل ${claimedMultiplier} للصنف رقم #${pid}`,
            'UNKNOWN_PACKAGING_UNIT',
            400,
          );
        }
        packUnit = byMultiplier[0];
      }
    }
    const isWeight = rows.length > 0 ? base.isWeight : isWeightUnitName(item.unitName);
    const baseUnitName = rows.length > 0 ? base.name : String(item.unitName || '').trim() || base.name;
    if (!packUnit && hasBreakdown) {
      packUnit = pickDefaultPackagingUnit(packUnits);
      if (!packUnit) {
        throw new AppError(
          `الصنف رقم #${pid} ليس له وحدة تعبئة معرفة، فلا يمكن تحميله بالكرتونة/القطعة`,
          'UNKNOWN_PACKAGING_UNIT',
          400,
        );
      }
    }
    // Bare-qty lines (supervisor review) still get the server's
    // default pack breakdown stored, so review/dispatch read the
    // same numbers the list recomputes.
    if (!packUnit && !isWeight) packUnit = pickDefaultPackagingUnit(packUnits);

    let qty = item.qty !== undefined && item.qty !== null ? Number(item.qty) : NaN;
    if (hasBreakdown) {
      const cartons = item.cartons !== undefined ? Number(item.cartons) : 0;
      const pieces = item.pieces !== undefined ? Number(item.pieces) : 0;
      if (!Number.isInteger(cartons) || cartons < 0 || !Number.isFinite(pieces) || pieces < 0) {
        throw new AppError(
          `تفصيل كراتين/قطع غير صالح للصنف رقم #${pid}: ${item.cartons} كرتونة + ${item.pieces} قطعة`,
          'INVALID_CARTON_BREAKDOWN',
          400,
        );
      }
      const derivedQty = convertToBase(cartons, {
        name: packUnit!.name,
        multiplier: packUnit!.multiplier,
        isWeight,
      });
      const breakdownQty = Number((derivedQty + pieces).toFixed(3));
      if (Number.isFinite(qty) && qty > 0) {
        if (Math.abs(breakdownQty - qty) > 0.0005) {
          throw new AppError(
            `تفصيل التحميل للصنف رقم #${pid} لا يطابق الكمية: ${cartons} ${packUnit!.name} + ${pieces} ${baseUnitName} = ${breakdownQty} لا ${qty}`,
            'CARTON_BREAKDOWN_QTY_MISMATCH',
            400,
          );
        }
      } else {
        qty = breakdownQty;
      }
    }
    if (Number.isFinite(qty) && qty > 0) {
      // Discrete base quantities must be 3dp-representable, the
      // same authority every other unit conversion uses.
      qty = convertToBase(qty, { name: baseUnitName, multiplier: 1, isWeight });
    }

    const breakdown = deriveCartonBreakdown(qty, packUnit, baseUnitName, isWeight);
    const normalized: Record<string, any> = {
      ...item,
      qty,
      unitName: baseUnitName,
      isWeight,
      packingText: breakdown.packingText,
    };
    if (packUnit && !isWeight) {
      normalized.cartons = breakdown.cartons;
      normalized.pieces = breakdown.pieces;
      normalized.cartonMultiplier = packUnit.multiplier;
      normalized.packagingUnitName = packUnit.name;
      normalized.packagingUnit = { name: packUnit.name, multiplier: packUnit.multiplier };
    } else {
      delete normalized.cartons;
      delete normalized.pieces;
      delete normalized.cartonMultiplier;
      delete normalized.packagingUnitName;
      delete normalized.packagingUnit;
    }
    return normalized as T;
  });
}
