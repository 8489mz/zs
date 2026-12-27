/**
 * INV-DOCUMENT-UNIT-MULTIPLIER-VERIFIED (recipes): a recipe line's
 * multiplier comes from the component's stored units, or from the
 * standard measure of its base unit. A stored line that does not change
 * keeps its multiplier.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { sql } from 'kysely';
import { bootInventoryFlow, insertRow } from '../helpers/inventory-flow-harness';

function refusal(code: string) {
  return (error: any) => {
    assert.equal(error.code, code, error.message);
    assert.match(String(error.message), /[؀-ۿ]/);
    return true;
  };
}

async function main(): Promise<void> {
  const flow = await bootInventoryFlow('EGP', 'recipe-units');
  const scope = { tenant_id: flow.tenantId, account_id: flow.accountId };

  const component = async (name: string, units: Array<[string, number]>): Promise<number> => {
    const id = await insertRow(flow.db, 'products', {
      ...scope,
      name,
      retail_price: 0,
      wholesale_price: 0,
      cost_price: 0,
      stock_qty: 0,
      is_active: true,
    });
    for (const [unit, multiplier] of units) {
      await insertRow(flow.db, 'product_units', {
        ...scope,
        product_id: id,
        name: unit,
        multiplier,
        is_base_unit: multiplier === 1,
      });
    }
    return id;
  };

  const finished = await component('finished', [['قطعة', 1]]);
  const boxed = await flow.createProduct('boxed');
  const kilos = await component('kilos', [['كجم', 1]]);
  const grams = await component('grams', [['جرام', 1]]);
  const bare = await component('bare', []);
  const tons = await component('tons', [['طن', 1]]);
  const packs = await component('packs', [['علبة', 1]]);
  const cartons = await component('cartons', [['كرتونة', 12]]);

  const bom = (lines: ReadonlyArray<readonly [number, string, number?]>) =>
    ({
      productId: finished,
      quantity: 1,
      lines: lines.map(([componentProductId, unitName, unitMultiplier]) => ({
        componentProductId,
        quantity: 2,
        unitName,
        ...(unitMultiplier === undefined ? {} : { unitMultiplier }),
        expectedCost: 1,
      })),
    }) as never;
  const stored = async (): Promise<number[]> =>
    (
      await sql<{ unit_multiplier: string }>`SELECT unit_multiplier FROM manufacturing_bom_lines
        WHERE tenant_id = ${flow.tenantId} ORDER BY component_product_id`.execute(flow.db)
    ).rows.map((row) => Number(row.unit_multiplier));
  const boms = async (): Promise<number> =>
    Number(
      (
        await sql<{
          n: string;
        }>`SELECT COUNT(*) AS n FROM manufacturing_boms WHERE tenant_id = ${flow.tenantId}`.execute(flow.db)
      ).rows[0].n,
    );

  for (const [lines, code] of [
    [[[boxed, 'كرتونة', 1]], 'DOCUMENT_UNIT_CHANGED'],
    [[[kilos, 'g', 1]], 'DOCUMENT_UNIT_CHANGED'],
    [[[grams, 'g', 0.001]], 'DOCUMENT_UNIT_CHANGED'],
    [[[kilos, 'شيكارة', 5]], 'UNKNOWN_DOCUMENT_UNIT'],
    [[[boxed, 'g', 0.001]], 'UNKNOWN_DOCUMENT_UNIT'],
  ] as Array<[Array<[number, string, number]>, string]>) {
    await assert.rejects(flow.manufacturing.createBom(bom(lines), flow.auth), refusal(code), JSON.stringify(lines));
  }
  // A sized measure with no conversion to the component's base unit is refused,
  // whether or not the request carries a multiplier.
  for (const line of [
    [boxed, 'g'],
    [boxed, 'g', 1],
    [tons, 'mg'],
    [tons, 'mg', 1],
    [packs, 'g'],
    [cartons, 'g'],
    [kilos, 'cm'],
    [kilos, 'dozen', 12],
  ] as Array<[number, string, number?]>) {
    await assert.rejects(
      flow.manufacturing.createBom(bom([line]), flow.auth),
      refusal('UNKNOWN_DOCUMENT_UNIT'),
      JSON.stringify(line),
    );
  }
  assert.equal(await boms(), 0);

  const { bomId } = await flow.manufacturing.createBom(
    bom([
      [boxed, 'كرتونة'],
      [kilos, 'g'],
      [grams, 'kg'],
      [bare, 'dozen', 12],
    ]),
    flow.auth,
  );
  assert.deepEqual(await stored(), [12, 0.001, 1000, 12]);

  // An unchanged stored line survives a later change of the product's units.
  await sql`UPDATE product_units SET multiplier = 24
    WHERE tenant_id = ${flow.tenantId} AND product_id = ${boxed} AND name = 'كرتونة'`.execute(flow.db);
  await flow.manufacturing.updateBom(bomId, bom([[boxed, 'كرتونة']]), flow.auth);
  assert.deepEqual(await stored(), [12]);
  await flow.manufacturing.updateBom(bomId, bom([[boxed, 'كرتونة', 12]]), flow.auth);
  assert.deepEqual(await stored(), [12]);
  await assert.rejects(
    flow.manufacturing.updateBom(bomId, bom([[boxed, 'كرتونة', 6]]), flow.auth),
    refusal('DOCUMENT_UNIT_CHANGED'),
  );
  assert.deepEqual(await stored(), [12]);

  // Recipes already saved are not rewritten.
  await flow.manufacturing.updateBom(bomId, bom([[grams, 'g']]), flow.auth);
  await sql`UPDATE manufacturing_bom_lines SET unit_multiplier = 0.001 WHERE tenant_id = ${flow.tenantId}`.execute(
    flow.db,
  );
  await flow.manufacturing.updateBom(bomId, bom([[grams, 'g']]), flow.auth);
  assert.deepEqual(await stored(), [0.001]);

  // A base label that is not a measure counts as one item.
  await flow.manufacturing.updateBom(
    bomId,
    bom([
      [packs, 'dozen'],
      [cartons, 'dozen'],
    ]),
    flow.auth,
  );
  assert.deepEqual(await stored(), [12, 12]);

  // A single measure of another kind stays one base unit.
  await flow.manufacturing.updateBom(bomId, bom([[boxed, 'kg']]), flow.auth);
  assert.deepEqual(await stored(), [1]);

  // A stored line stays valid on edit even when its measure has no conversion.
  await sql`UPDATE manufacturing_bom_lines SET unit_name = 'g', unit_multiplier = 0.001
    WHERE tenant_id = ${flow.tenantId}`.execute(flow.db);
  await flow.manufacturing.updateBom(bomId, bom([[boxed, 'g']]), flow.auth);
  assert.deepEqual(await stored(), [0.001]);

  await flow.db.destroy();
  console.log('PASS manufacturing-unit-authority');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
