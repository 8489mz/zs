import { AppError } from '../../../common/errors/app-error';
import { allocateLandedCosts } from '../engines/landed-cost-allocation.engine';
import { exactBaseQty } from '../../../common/utils/unit-base-qty.util';
import { fromMinorUnits, toMinorUnits } from '../../accounting/engines/money-minor-units.engine';
import type { DiscountAllocatedPurchaseItem } from './purchases-write.helper';
import type { UpsertPurchaseDto } from '../dto/upsert-purchase.dto';
import type { AtReceiptLandedCosts } from '../services/purchases-write.types';

/*
 * At-receipt landed-cost validation/allocation, extracted verbatim from
 * PurchasesWriteCreateService (file-size cap) — same rules, same errors.
 */

/*
 * INV-LANDED-COST-ALLOCATION: freight carried on the invoice itself.
 * The invoice total is payable to this supplier alone, so a landed
 * cost naming any other vendor fails closed here — third-party
 * freight (carrier, customs broker) still belongs to the
 * post-posting landed-costs step, which credits each vendor
 * separately. A purchase order carries no receipt yet, so freight
 * on it is rejected too; the receipt is where the cost blends.
 * Amounts must land exactly on the tenant's book digits.
 */
export function validateAtReceiptLandedCosts(
  landedCosts: UpsertPurchaseDto['landedCosts'],
  moneyDigits: 2 | 3,
  supplierId: number,
  lifecycleStatus?: string,
): AtReceiptLandedCosts | null {
  if (!landedCosts || !Array.isArray(landedCosts.costs) || !landedCosts.costs.length) return null;
  if (lifecycleStatus === 'purchase_order') {
    throw new AppError(
      'لا يمكن تحميل شحن على أمر شراء قبل الاستلام؛ أضف الشحن عند إنشاء فاتورة الشراء.',
      'PURCHASE_LANDED_COST_UNSUPPORTED_DOCUMENT',
      400,
    );
  }
  const allocationMethod = landedCosts.allocationMethod || 'value';
  if (allocationMethod !== 'value' && allocationMethod !== 'qty' && allocationMethod !== 'equal') {
    throw new AppError('طريقة توزيع الشحن غير صالحة.', 'PURCHASE_LANDED_COST_INVALID_METHOD', 400);
  }
  const costTypes = new Set(['freight', 'customs', 'handling', 'insurance', 'other']);
  let totalMinor = 0;
  const costs = landedCosts.costs.map((cost) => {
    if (!costTypes.has(String(cost.costType))) {
      throw new AppError('نوع تكلفة الوصول غير صالح.', 'PURCHASE_LANDED_COST_INVALID_TYPE', 400);
    }
    if (!String(cost.description || '').trim()) {
      throw new AppError('وصف تكلفة الوصول مطلوب.', 'PURCHASE_LANDED_COST_INVALID', 400);
    }
    let minor: number;
    try {
      minor = toMinorUnits(Number(cost.amount), moneyDigits);
      if (minor <= 0) throw new Error('Non-positive');
    } catch {
      throw new AppError('مبالغ الشحن لا تطابق دقة عملة الأساس.', 'PURCHASE_LANDED_COST_PRECISION', 400);
    }
    totalMinor += minor;
    if (!Number.isSafeInteger(totalMinor)) {
      throw new AppError('مبالغ الشحن لا تطابق دقة عملة الأساس.', 'PURCHASE_LANDED_COST_PRECISION', 400);
    }
    const vendorId = cost.vendorId == null ? null : Number(cost.vendorId);
    if (vendorId != null && (!Number.isSafeInteger(vendorId) || vendorId <= 0)) {
      throw new AppError('معرّف مورد الشحن غير صالح.', 'PURCHASE_LANDED_COST_INVALID_VENDOR', 400);
    }
    if (vendorId != null && vendorId !== Number(supplierId)) {
      throw new AppError(
        'الشحن في الفاتورة نفسها يكون من مورد الفاتورة؛ شحن مورد آخر يضاف بعد الترحيل من خطوة تكاليف الوصول.',
        'PURCHASE_LANDED_COST_VENDOR_MISMATCH',
        400,
      );
    }
    return {
      costType: cost.costType,
      description: String(cost.description).trim(),
      amount: Number(cost.amount),
      vendorId,
    };
  });
  const total = fromMinorUnits(totalMinor, moneyDigits);
  if (!(total > 0)) {
    throw new AppError('مبالغ الشحن لا تطابق دقة عملة الأساس.', 'PURCHASE_LANDED_COST_PRECISION', 400);
  }
  return { total, allocationMethod, notes: String(landedCosts.notes || '').trim(), costs };
}

/*
 * Split at-receipt freight over the stocked lines only, by the same
 * basis the post-posting step uses ('value' by default). Service
 * lines never carry freight into stock: their amount is expensed
 * by postPurchase, never capitalised. The canonical allocator sums
 * exactly at book digits, so no penny is lost or invented.
 */
export function allocateAtReceiptLandedCosts(
  items: DiscountAllocatedPurchaseItem[],
  landed: { total: number; allocationMethod: 'value' | 'qty' | 'equal' },
  moneyDigits: 2 | 3,
): Map<number, number> {
  const stocked = items.map((item, index) => ({ item, index })).filter(({ item }) => !item.isService);
  if (!stocked.length) {
    throw new AppError(
      'الشحن يحتاج صنفاً مخزنياً واحداً على الأقل في الفاتورة؛ سطور الخدمة وحدها لا تحمل تكلفة وصول.',
      'PURCHASE_LANDED_COST_NO_STOCKED_ITEMS',
      400,
    );
  }
  const weights = stocked.map(({ item }) => {
    if (landed.allocationMethod === 'qty')
      return Math.max(0, exactBaseQty(Number(item.qty || 0), Number(item.unitMultiplier || 1)));
    if (landed.allocationMethod === 'equal') return 1;
    return Math.max(0, Number(item.effectiveLineTotal || 0));
  });
  const shares = allocateLandedCosts(landed.total, weights, moneyDigits);
  const result = new Map<number, number>();
  stocked.forEach(({ index }, i) => result.set(index, shares[i]));
  return result;
}
