import { sql, type Kysely } from 'kysely';

/**
 * 0396 — INV-PURCHASE-UNIT-BONUS-DISCOUNT.
 *
 * A purchase line can carry a free bonus quantity in the same
 * purchase unit (buy 10 cartons, 1 carton free). The bonus enters
 * stock with the paid quantity and the paid line value spreads over
 * qty + bonus_qty, so the stored unit cost already reflects the
 * bonus. Existing rows start at 0: no bonus, unchanged behaviour.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE purchase_items
      ADD COLUMN IF NOT EXISTS bonus_qty numeric(14, 3) NOT NULL DEFAULT 0
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE purchase_items DROP COLUMN IF EXISTS bonus_qty
  `.execute(db);
}
