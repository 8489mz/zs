import { Kysely } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';

export type SaleWacPostingPort = {
  revalueStockReceipt?: (
    queryable: Kysely<Database>,
    tenantId: string,
    productId: number,
    afterQty: number,
    qty: number,
    value: number,
  ) => Promise<{ cogsVariance: number } | void>;
  revalueStockReturn?: (
    queryable: Kysely<Database>,
    tenantId: string,
    productId: number,
    globalAfter: number,
    returnedQty: number,
    returnedValue: number,
  ) => Promise<{ residualVariance: number } | void>;
  postNegativeStockCogsVariance?: (
    queryable: Kysely<Database>,
    params: {
      sourceType: string;
      sourceId: number;
      docLabel?: string | null;
      items: Array<{ productId: number; cogsVariance: number; branchId?: number | null; locationId?: number | null }>;
      branchId?: number | null;
      locationId?: number | null;
    },
    actor: AuthContext,
  ) => Promise<{ posted: boolean; journalEntryId: number | null; totalVariance: number }>;
};

type SaleModifierCostEntry = {
  productId?: number | string | null;
  componentProductId?: number | string | null;
  component_product_id?: number | string | null;
  qty?: number | string | null;
  consumptionQty?: number | string | null;
  consumption_qty?: number | string | null;
  costPrice?: number | string | null;
  cost_price?: number | string | null;
};

export type SaleLineFrozenCostBreakdown = {
  hasValidCost: boolean;
  parentBaseUnitCost: number;
  modifierBaseUnitCosts: Map<number, number>;
};

export function parseSaleLineFrozenCosts(line: {
  cost_price?: number | string | null;
  costPrice?: number | string | null;
  unit_multiplier?: number | string | null;
  unitMultiplier?: number | string | null;
  modifiers?: unknown;
}): SaleLineFrozenCostBreakdown {
  const rawCost = line.cost_price !== undefined ? line.cost_price : line.costPrice;
  const rawMult = line.unit_multiplier !== undefined ? line.unit_multiplier : line.unitMultiplier;
  const multiplier = Number(rawMult || 1) > 0 ? Number(rawMult || 1) : 1;
  const modifierBaseUnitCosts = new Map<number, number>();
  if (rawCost == null) {
    return { hasValidCost: false, parentBaseUnitCost: 0, modifierBaseUnitCosts };
  }
  const lineCost = Number(rawCost);
  if (!Number.isFinite(lineCost) || lineCost < 0) {
    return { hasValidCost: false, parentBaseUnitCost: 0, modifierBaseUnitCosts };
  }

  let parsedModifiers: SaleModifierCostEntry[] = [];
  if (Array.isArray(line.modifiers)) {
    parsedModifiers = line.modifiers as SaleModifierCostEntry[];
  } else if (typeof line.modifiers === 'string' && line.modifiers.trim()) {
    try {
      const parsed = JSON.parse(line.modifiers);
      if (Array.isArray(parsed)) parsedModifiers = parsed as SaleModifierCostEntry[];
    } catch {
      parsedModifiers = [];
    }
  }

  let modifiersCostPerSaleUnit = 0;
  for (const mod of parsedModifiers) {
    const compId = Number(mod?.productId ?? mod?.componentProductId ?? mod?.component_product_id ?? 0);
    const modQty = Number(mod?.qty ?? 1);
    const rate = Number(mod?.consumptionQty ?? mod?.consumption_qty ?? 1);
    const rawModCost = mod?.costPrice !== undefined ? mod.costPrice : mod?.cost_price;
    const modCostPerRate = rawModCost == null ? 0 : Number(rawModCost);
    if (Number.isFinite(modCostPerRate) && modCostPerRate >= 0 && Number.isFinite(modQty) && modQty > 0) {
      modifiersCostPerSaleUnit += modQty * modCostPerRate;
      if (compId > 0 && Number.isFinite(rate) && rate > 0) {
        modifierBaseUnitCosts.set(compId, Number((modCostPerRate / rate).toFixed(6)));
      }
    }
  }

  const parentSaleUnitCost = Math.max(0, lineCost - modifiersCostPerSaleUnit);
  const parentBaseUnitCost = Number((parentSaleUnitCost / multiplier).toFixed(6));
  return { hasValidCost: true, parentBaseUnitCost, modifierBaseUnitCosts };
}

export type WacProductAccumulator = Map<number, { qty: number; value: number; globalAfter: number }>;

export function recordWacMovementAccumulation(
  acc: WacProductAccumulator,
  productId: number,
  qty: number,
  baseUnitCost: number,
  globalAfter: number,
): void {
  if (!(qty > 0) || !Number.isFinite(baseUnitCost) || baseUnitCost < 0) return;
  const prev = acc.get(productId);
  acc.set(productId, {
    qty: Number(((prev?.qty ?? 0) + qty).toFixed(3)),
    value: (prev?.value ?? 0) + qty * baseUnitCost,
    globalAfter,
  });
}

export async function applyCancelledSaleWacReblend(
  trx: Kysely<Database>,
  accountingPosting: SaleWacPostingPort | null | undefined,
  params: {
    tenantId: string;
    roundBookMoney: (value: number) => number;
    restoredByProduct: WacProductAccumulator;
    saleId?: number;
    docLabel?: string | null;
    branchId?: number | null;
    locationId?: number | null;
    auth?: AuthContext;
  },
): Promise<void> {
  if (typeof accountingPosting?.revalueStockReceipt !== 'function') return;
  const productIds = [...params.restoredByProduct.keys()].sort((a, b) => a - b);
  const variances: Array<{
    productId: number;
    cogsVariance: number;
    branchId?: number | null;
    locationId?: number | null;
  }> = [];
  for (const productId of productIds) {
    const entry = params.restoredByProduct.get(productId)!;
    if (!(entry.qty > 0.0001)) continue;
    const value = params.roundBookMoney(Math.max(0, entry.value));
    const valuation = await accountingPosting.revalueStockReceipt(
      trx,
      params.tenantId,
      productId,
      entry.globalAfter,
      entry.qty,
      value,
    );
    if (valuation && valuation.cogsVariance !== 0) {
      variances.push({
        productId,
        cogsVariance: valuation.cogsVariance,
        branchId: params.branchId ?? null,
        locationId: params.locationId ?? null,
      });
    }
  }
  if (
    variances.length > 0 &&
    params.auth &&
    params.saleId &&
    typeof accountingPosting.postNegativeStockCogsVariance === 'function'
  ) {
    await accountingPosting.postNegativeStockCogsVariance(
      trx,
      {
        sourceType: 'sale_cancel',
        sourceId: params.saleId,
        docLabel: params.docLabel || `S-${params.saleId}`,
        items: variances,
        branchId: params.branchId ?? null,
        locationId: params.locationId ?? null,
      },
      params.auth,
    );
  }
}

export async function applyEditedSaleWacReblend(
  trx: Kysely<Database>,
  accountingPosting: SaleWacPostingPort | null | undefined,
  params: {
    tenantId: string;
    roundBookMoney: (value: number) => number;
    restoredByProduct: WacProductAccumulator;
    deductedByProduct: WacProductAccumulator;
    saleId?: number;
    docLabel?: string | null;
    branchId?: number | null;
    locationId?: number | null;
    auth?: AuthContext;
  },
): Promise<void> {
  if (
    typeof accountingPosting?.revalueStockReceipt !== 'function' ||
    typeof accountingPosting?.revalueStockReturn !== 'function'
  ) {
    return;
  }
  const productIds = Array.from(new Set([...params.restoredByProduct.keys(), ...params.deductedByProduct.keys()])).sort(
    (a, b) => a - b,
  );
  const variances: Array<{
    productId: number;
    cogsVariance: number;
    branchId?: number | null;
    locationId?: number | null;
  }> = [];
  for (const productId of productIds) {
    const restored = params.restoredByProduct.get(productId);
    const deducted = params.deductedByProduct.get(productId);
    const restoredQty = restored?.qty ?? 0;
    const deductedQty = deducted?.qty ?? 0;
    const netQty = Number((restoredQty - deductedQty).toFixed(3));
    if (Math.abs(netQty) <= 0.0001) continue;

    const netValue = params.roundBookMoney((restored?.value ?? 0) - (deducted?.value ?? 0));
    const currentProduct = await trx
      .selectFrom('products')
      .select('stock_qty')
      .where('id', '=', productId)
      .where('tenant_id', '=', params.tenantId)
      .executeTakeFirst();
    if (!currentProduct) continue;
    const finalGlobalQty = Number(currentProduct.stock_qty || 0);

    if (netQty > 0 && netValue >= 0) {
      const valuation = await accountingPosting.revalueStockReceipt(
        trx,
        params.tenantId,
        productId,
        finalGlobalQty,
        netQty,
        netValue,
      );
      if (valuation && valuation.cogsVariance !== 0) {
        variances.push({
          productId,
          cogsVariance: valuation.cogsVariance,
          branchId: params.branchId ?? null,
          locationId: params.locationId ?? null,
        });
      }
    } else if (netQty < 0 && netValue <= 0) {
      const reblend = await accountingPosting.revalueStockReturn(
        trx,
        params.tenantId,
        productId,
        finalGlobalQty,
        Math.abs(netQty),
        Math.abs(netValue),
      );
      if (reblend && reblend.residualVariance) {
        variances.push({
          productId,
          cogsVariance: reblend.residualVariance,
          branchId: params.branchId ?? null,
          locationId: params.locationId ?? null,
        });
      }
    }
  }
  if (
    variances.length > 0 &&
    params.auth &&
    params.saleId &&
    typeof accountingPosting.postNegativeStockCogsVariance === 'function'
  ) {
    await accountingPosting.postNegativeStockCogsVariance(
      trx,
      {
        sourceType: 'sale_edit',
        sourceId: params.saleId,
        docLabel: params.docLabel || `S-${params.saleId}`,
        items: variances,
        branchId: params.branchId ?? null,
        locationId: params.locationId ?? null,
      },
      params.auth,
    );
  }
}
