/*
 * Smart shelf replenishment (INV-INVENTORY-SMART-SHELF-REROUTE, Round 9 P2 #2).
 *
 * THE GAP (#9, G4): the smart-shelf engine was wrong in three ways.
 * (1) The "short" verdict was shop-scoped: a product counted as
 * low-stock whenever the shop shelf held less than the static
 * reorder point — and wholesale stock lives in the warehouses, so
 * nearly every product qualified, even with zero shop sales in the
 * coverage window, and the list flooded with suggested moves for
 * goods nobody was buying at that shop.
 * (2) An empty chosen source forced suggestedQty 0 and never
 * re-routed: the alternatives WERE computed and shown only as a
 * hint chip, while the row stayed un-actionable and the approve
 * step drew everything from the one chosen source.
 * (3) The "out of ALL warehouses" badge was computed from location
 * rows only (source empty AND no alternatives), while the
 * enterprise total fell back to the global product column — so a
 * product with stock on the global column but no location rows was
 * branded out of every warehouse. The enterprise total itself had
 * the same hole: a zero sum over existing location rows fell back
 * to the global column, because 0 is falsy.
 *
 * THE RULE: the "short" verdict is demand-based — low_stock means
 * the shelf holds at most one coverage window of observed shop
 * sales; a shelf below a static reorder point with no shop sales
 * is no longer "short". An empty shelf with no shop sales is still
 * listed as out_of_stock (a visible, supervisor-deletable signal).
 * When the chosen source is empty, the suggestion re-routes to the
 * alternative location holding the most stock: the quantity is
 * drawn from there, the row names its real source, and the approve
 * step executes one transfer per effective source. Only when no
 * location anywhere can supply the item is it
 * unavailable_in_source with quantity 0. The enterprise-out badge
 * is driven by the enterprise total (location rows when they exist,
 * global column only when the product has no location rows at all),
 * never by the emptiness of the alternatives list. The target
 * requirement, carton rounding and purchase-deadline formulas are
 * unchanged.
 *
 * HARNESS: the real pure engine
 * (backend/src/modules/inventory/engines/inventory-replenishment.engine.ts),
 * imported identically by the production service and this spec, plus
 * source pins for the service wiring (engine call, enterprise-total
 * lookup) and the modal wiring (per-source execution, badge and
 * stepper gates). No DB, no DOM, no React render: the live modal
 * behaviour is verified by the frontend suite in CI.
 *
 * RED-PROOF: before the fix this spec failed — the engine module
 * did not exist, the service carried the inline shop-scoped verdict
 * and the falsy enterprise-total fallback, and the modal gated the
 * stepper on the chosen source and never grouped execution by
 * source.
 *
 * ROUND 10 A12 EXTENSION: the shelf was unreachable from POS — the
 * only entry was the inventory header button and an out-of-stock POS
 * card click only toasted. The POS panel now lazy-opens this modal
 * focused on the clicked product (same endpoint, same engine), and
 * the modal renders every alternative warehouse with its quantity.
 *
 * Run from `backend/` (NOT plain node):
 *   `npx ts-node test/critical/inventory-smart-shelf.spec.ts`
 * It is not in the `test:critical` chain in package.json: the new
 * backend spec is unwired by design, wiring is a separate step.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateSmartShelfSuggestion } from '../../src/modules/inventory/engines/inventory-replenishment.engine';

const NEW_INV = 'INV-INVENTORY-SMART-SHELF-REROUTE';

const REPO_ROOT = resolve(__dirname, '../../..');
const ENGINE_PATH = resolve(REPO_ROOT, 'backend/src/modules/inventory/engines/inventory-replenishment.engine.ts');
const SERVICE_PATH = resolve(REPO_ROOT, 'backend/src/modules/inventory/services/inventory-replenishment.service.ts');
const MODAL_PATH = resolve(REPO_ROOT, 'frontend/src/features/inventory/components/SmartReplenishmentModal.tsx');
const POS_PANEL_PATH = resolve(REPO_ROOT, 'frontend/src/features/pos/components/PosProductsPanel.tsx');
const AR_LOCALE_PATH = resolve(REPO_ROOT, 'frontend/src/locales/ar.json');

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    productId: 101,
    productName: 'صنف اختبار',
    barcode: '6220000001017',
    shopStock: 0,
    sourceStock: 50,
    totalEnterpriseStock: 50,
    alternativeLocations: [],
    soldQty: 0,
    reorderPoint: 0,
    costPrice: 10,
    salePrice: 15,
    coverDays: 2,
    ...overrides,
  };
}

async function main(): Promise<void> {
  // 1. Cause 1 — the flood: a shelf below a static reorder point
  // with ZERO shop sales in the window is no longer a candidate.
  // Pre-fix the inline verdict flagged it low_stock and suggested
  // a move of reorderPoint * 2 - shopStock units nobody buys.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({ shopStock: 2, reorderPoint: 10, soldQty: 0, sourceStock: 50 }),
    );
    assert.equal(result, null, 'no shop sales + shelf below reorder point must not suggest anything');
  }

  // 2. Cause 1 — demand-based low: the shelf holds at most one
  // window of observed shop sales, so it is genuinely short.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({ shopStock: 3, soldQty: 10, reorderPoint: 0, sourceStock: 50, totalEnterpriseStock: 53 }),
    );
    assert.ok(result, 'a demand-short shelf must be a candidate');
    assert.equal(result.urgency, 'low_stock', 'shelf 3 vs 10 sold must be low_stock');
    assert.equal(result.suggestedQty, 7, 'target 10 - shelf 3 = 7 units');
    assert.equal(result.dailySalesRate, 5, 'daily rate is window sales / cover days');
    assert.equal(result.daysOfSupplyRemaining, 10, 'enterprise 53 / rate 5 = 10 days of supply');
  }

  // 3. Sales replenish: the shelf covers the window sales, so it
  // only tops up what sold — never a "short" badge.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({ shopStock: 20, soldQty: 5, reorderPoint: 0, sourceStock: 50, totalEnterpriseStock: 70 }),
    );
    assert.ok(result, 'a selling product with a covered shelf must be a candidate');
    assert.equal(result.urgency, 'sales_replenish', 'shelf 20 vs 5 sold must be sales_replenish');
    assert.equal(result.suggestedQty, 5, 'replenish exactly what sold');
  }

  // 4. Low boundary: shelf == one window of sales is still short
  // (it runs out inside the next window); one unit more is not.
  {
    const atBoundary = evaluateSmartShelfSuggestion(
      baseInput({ shopStock: 5, soldQty: 5, reorderPoint: 0, sourceStock: 50 }),
    );
    assert.ok(atBoundary);
    assert.equal(atBoundary.urgency, 'low_stock', 'shelf == window sales must be low_stock');
    assert.equal(atBoundary.suggestedQty, 1, 'target 6 - shelf 5 = 1 unit');
    const aboveBoundary = evaluateSmartShelfSuggestion(
      baseInput({ shopStock: 6, soldQty: 5, reorderPoint: 0, sourceStock: 50 }),
    );
    assert.ok(aboveBoundary);
    assert.equal(aboveBoundary.urgency, 'sales_replenish', 'shelf 6 vs 5 sold must be sales_replenish');
  }

  // 5. An empty shelf with no shop sales is still listed as
  // out_of_stock — a visible signal, not a demand verdict.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({ shopStock: 0, soldQty: 0, reorderPoint: 0, sourceStock: 50, totalEnterpriseStock: 50 }),
    );
    assert.ok(result, 'an empty shelf must still be listed');
    assert.equal(result.urgency, 'out_of_stock', 'empty shelf must be out_of_stock');
    assert.equal(result.suggestedQty, 6, 'default target 6 from an empty shelf');
  }

  // 6. Cause 2 — re-route: the chosen source is empty but another
  // warehouse holds stock, so the suggestion draws from the
  // fullest alternative instead of forcing quantity 0.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({
        shopStock: 0,
        soldQty: 4,
        reorderPoint: 0,
        sourceStock: 0,
        totalEnterpriseStock: 11,
        alternativeLocations: [
          { locationId: 7, locationName: 'مخزن ب', qty: 3 },
          { locationId: 9, locationName: 'مخزن ج', qty: 8 },
        ],
      }),
    );
    assert.ok(result, 'a re-routable item must be a candidate');
    assert.equal(result.urgency, 'out_of_stock', 'a re-routed item is out at the shop, not unavailable');
    assert.equal(result.suggestedQty, 6, 'target 6 drawn from the fullest alternative');
    assert.equal(result.sourcedFromLocationId, 9, 'the fullest alternative (8 units) is the source');
    assert.equal(result.sourcedFromLocationName, 'مخزن ج', 'the routed source name must travel with the row');
    assert.equal(result.effectiveSourceStock, 8, 'the effective source stock is the alternative stock');
    assert.equal(result.outOfEnterpriseStock, false, 'enterprise stock 11 means not out everywhere');
  }

  // 7. Cause 2 — re-route caps at the alternative stock.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({
        shopStock: 0,
        soldQty: 20,
        reorderPoint: 0,
        sourceStock: 0,
        totalEnterpriseStock: 5,
        alternativeLocations: [{ locationId: 7, locationName: 'مخزن ب', qty: 5 }],
      }),
    );
    assert.ok(result);
    assert.equal(result.suggestedQty, 5, 'a 20-unit need from a 5-unit alternative suggests 5');
    assert.equal(result.sourcedFromLocationId, 7, 'the only alternative is the source');
  }

  // 8. Cause 2 — nowhere to draw from: quantity 0 and
  // unavailable_in_source, exactly as before.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({
        shopStock: 0,
        soldQty: 4,
        reorderPoint: 0,
        sourceStock: 0,
        totalEnterpriseStock: 0,
        alternativeLocations: [],
      }),
    );
    assert.ok(result, 'an unsuppliable item stays listed so the supervisor sees it');
    assert.equal(result.urgency, 'unavailable_in_source', 'no source anywhere must be unavailable_in_source');
    assert.equal(result.suggestedQty, 0, 'no source anywhere suggests 0');
    assert.equal(result.effectiveSourceStock, 0, 'the effective source stock is 0');
    assert.equal(result.sourcedFromLocationId, undefined, 'no alternative means no routed source');
    assert.equal(result.outOfEnterpriseStock, true, 'enterprise total 0 means out everywhere');
  }

  // 9. Cause 3 — the enterprise-out badge follows the enterprise
  // total, not the alternatives list: stock on the global column
  // with no location rows is NOT out of every warehouse.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({
        shopStock: 0,
        soldQty: 4,
        reorderPoint: 0,
        sourceStock: 0,
        totalEnterpriseStock: 12,
        alternativeLocations: [],
      }),
    );
    assert.ok(result);
    assert.equal(result.outOfEnterpriseStock, false, 'global-column stock 12 is not out of every warehouse');
    assert.equal(result.urgency, 'unavailable_in_source', 'unlocated stock still cannot be drawn');
  }

  // 10. Carton rounding is preserved by the extraction: a 7-unit
  // need in 12-unit cartons suggests one full carton.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({
        shopStock: 0,
        soldQty: 7,
        reorderPoint: 0,
        sourceStock: 50,
        totalEnterpriseStock: 50,
        packUnit: { name: 'كرتونة', multiplier: 12 },
      }),
    );
    assert.ok(result);
    assert.equal(result.suggestedQty, 12, '7 units round up to one 12-unit carton');
    assert.equal(result.cartonsCount, 1, 'one carton');
    assert.equal(result.cartonMultiplier, 12, 'the carton multiplier travels with the row');
  }

  // 10b. INV-VAN-PACKAGING-UNITS-ALL: with علبة x6 + كرتونة x24 the
  // service hands the engine the sale-default/largest pack, so a
  // 7-unit need rounds to one 24-unit carton, not two 6-unit boxes.
  {
    const result = evaluateSmartShelfSuggestion(
      baseInput({
        shopStock: 0,
        soldQty: 7,
        reorderPoint: 0,
        sourceStock: 100,
        totalEnterpriseStock: 100,
        packUnit: { name: 'كرتونة', multiplier: 24 },
      }),
    );
    assert.ok(result);
    assert.equal(result.suggestedQty, 24, '7 units round up to one 24-unit carton');
    assert.equal(result.cartonName, 'كرتونة');
    const src = readFileSync(SERVICE_PATH, 'utf8');
    assert.ok(
      src.includes('pickDefaultPackagingUnit(collectPackagingUnits(units))'),
      'the service must choose the sale-default/largest pack, not the smallest factor',
    );
  }

  // 11. Service wiring: the service calls the engine, never the
  // old inline shop-scoped verdict, and the enterprise total uses
  // a has() lookup so a zero sum over existing location rows does
  // not fall back to the global column.
  {
    const src = readFileSync(SERVICE_PATH, 'utf8');
    assert.ok(
      src.includes("from '../engines/inventory-replenishment.engine'"),
      'the service must import the smart-shelf engine',
    );
    assert.ok(src.includes('evaluateSmartShelfSuggestion('), 'the service must evaluate candidates through the engine');
    assert.ok(
      !src.includes('shopStock <= reorderPoint'),
      'the old shop-scoped short verdict must be gone from the service',
    );
    assert.ok(src.includes('productTotalEnterpriseStockMap.has(pid)'), 'the enterprise total must use a has() lookup');
    assert.ok(
      !src.includes('productTotalEnterpriseStockMap.get(pid) || Number(product.stock_qty'),
      'the falsy enterprise-total fallback must be gone',
    );
  }

  // 12. Modal wiring: approve executes one transfer per effective
  // source, the badge and the stepper follow the routed source,
  // and the old "available in alternatives" wording is gone.
  {
    const src = readFileSync(MODAL_PATH, 'utf8');
    assert.ok(
      src.includes('it.sourcedFromLocationId ?? Number(fromLocationId)'),
      'approve must group items by their effective (routed) source',
    );
    assert.ok(src.includes('setPrintedTransfers('), 'one print list per executed transfer group');
    assert.ok(
      src.includes('item.outOfEnterpriseStock'),
      'the out-of-all-warehouses badge must follow the enterprise total',
    );
    assert.ok(
      src.includes('item.effectiveSourceStock <= 0'),
      'the quantity stepper must gate on the effective source stock',
    );
    assert.ok(!src.includes('متاح ببدائل'), 'the hint-only alternatives wording must be gone');
    assert.ok(src.includes('سيتم الصرف من'), 'a re-routed row must name the warehouse it draws from');
    assert.ok(
      !src.includes('item.warehouseStock <= 0 && (!item.alternativeLocations'),
      'the badge must no longer be computed from location rows only',
    );
  }

  // 13. Locale: the unavailable strip label no longer promises
  // alternatives that the engine now routes instead of hinting.
  {
    const ar = JSON.parse(readFileSync(AR_LOCALE_PATH, 'utf8')) as {
      inventory: { smart_replenishment_modal: Record<string, string> };
    };
    assert.equal(
      ar.inventory.smart_replenishment_modal.s23,
      'غير متوفر بأي مستودع',
      'the unavailable strip label must not promise alternatives',
    );
  }

  // 14. Round 10 A12 — POS reachability: an out-of-stock card click
  // opens the smart shelf focused on that product instead of only
  // toasting, and the modal is lazy so the POS bundle never carries
  // it. The toast survives only for a product with no numeric
  // server id (offline provisional).
  {
    const src = readFileSync(POS_PANEL_PATH, 'utf8');
    assert.ok(
      src.includes("import('@/features/inventory/components/SmartReplenishmentModal')"),
      'the POS panel must lazy-load the smart-shelf modal',
    );
    assert.ok(
      src.includes('setSmartShelfProduct({ id: productId, name: firstProduct?.name || group.title })'),
      'an out-of-stock activation must open the shelf for the clicked product',
    );
    assert.ok(
      src.includes('focusProductId={smartShelfProduct.id}'),
      'the modal must open focused on the clicked product',
    );
    assert.ok(
      src.includes('Number.isInteger(productId) && productId > 0'),
      'only a numeric server product id may open the shelf',
    );
  }

  // 15. Round 10 A12 — focused modal: the suggestions response is
  // filtered to the focused product, every alternative warehouse
  // renders with its own quantity, and a focused product missing
  // from the suggestions gets its own empty state (never the
  // "shelves are full" message).
  {
    const src = readFileSync(MODAL_PATH, 'utf8');
    assert.ok(
      src.includes('suggestionsQuery.data.items.filter((it) => it.productId === focusProductId)'),
      'a focused open must keep only the focused product row',
    );
    assert.ok(
      src.includes('item.alternativeLocations.map((alt) =>'),
      'every alternative warehouse must render',
    );
    assert.ok(
      src.includes('{alt.locationName}: {alt.qty}'),
      'each alternative warehouse must show its own quantity',
    );
    assert.ok(
      src.includes("t('inventory.smart_replenishment_modal.s53'"),
      'a focused product missing from suggestions needs its own empty state',
    );
    assert.ok(
      src.includes('inventoryReplenishmentApi.getSuggestions(Number(fromLocationId), Number(toLocationId), coverDays)'),
      'the focused open must call the existing suggestions endpoint unchanged',
    );
  }


  // 16. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  {
    const invariants = readFileSync(resolve(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('inventory-smart-shelf: all cases passed');
}

main()
  .then(async () => {
    console.log('inventory-smart-shelf: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
