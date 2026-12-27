import { Kysely, sql } from 'kysely';

type Column = { column_name: string; data_type: string };

function filler(type: string, column: string): unknown {
  if (/int|numeric|double|real/.test(type)) return 1;
  if (type === 'boolean') return false;
  if (/timestamp|date/.test(type)) return '2026-01-15';
  if (/json/.test(type)) return '{}';
  if (type === 'uuid') return '00000000-0000-4000-8000-000000000001';
  return column === 'tenant_id' || column === 'account_id' ? 'default' : 'seed';
}

/**
 * Insert one row into whatever shape the table has at this schema version:
 * required columns without a default get a filler; `values` wins, and keys
 * the table does not have are ignored.
 */
export async function seedRow(db: Kysely<any>, table: string, values: Record<string, unknown>): Promise<void> {
  const all = await sql<Column & { required: boolean }>`
    select column_name, data_type, (is_nullable = 'NO' and column_default is null) as required
    from information_schema.columns where table_schema = 'public' and table_name = ${table}
  `.execute(db);
  const row: Record<string, unknown> = {};
  for (const column of all.rows) {
    if (column.column_name in values) row[column.column_name] = values[column.column_name];
    else if (column.required && column.column_name !== 'id') {
      row[column.column_name] = filler(column.data_type, column.column_name);
    }
  }
  await db.insertInto(table).values(row).execute();
}
