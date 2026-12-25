/**
 * Names the column behind a rejected bind parameter
 * (INV-DB-ERROR-NAMES-FIELD).
 *
 * Postgres reports 22P02 ("invalid input syntax for type integer")
 * without a column: at most it says which parameter ($2) or value it
 * refused. The column is only recoverable from the compiled SQL, so
 * the Kysely error log hook resolves it here and stamps it on the
 * error before it reaches the exception filter.
 */

type RejectedQuery = { readonly sql: string; readonly parameters: readonly unknown[] };
type QueryField = { table?: string; column?: string };

const INSERT_HEAD = /insert into (?:"[^"]+"\.)?"([^"]+)" \(([^)]*)\) values /i;
const UPDATE_HEAD = /^\s*update (?:"[^"]+"\.)?"([^"]+)"/i;

function rejectedParameterIndex(error: { message?: unknown; where?: unknown }, parameters: readonly unknown[]): number {
  const fromContext = String(error.where ?? '').match(/\$(\d+)/)?.[1];
  if (fromContext) return Number(fromContext);
  // Older servers omit the parameter number: accept the quoted value
  // only when exactly one parameter carries it.
  const value = String(error.message ?? '').match(/"([^"]*)"\s*$/)?.[1];
  if (value === undefined) return 0;
  const hits = parameters.flatMap((parameter, index) => (String(parameter) === value ? [index + 1] : []));
  return hits.length === 1 ? hits[0] : 0;
}

/** Position of `$index` inside its `(…)` row of a VALUES list, or -1. */
function valuesPosition(values: string, index: number): number {
  let depth = 0;
  let position = 0;
  let quoted = false;
  for (let i = 0; i < values.length; i++) {
    const char = values[i];
    if (char === "'") quoted = !quoted;
    if (quoted) continue;
    if (char === '(') {
      depth++;
      if (depth === 1) position = 0;
    } else if (char === ')') depth--;
    else if (char === ',' && depth === 1) position++;
    else if (char === '$' && Number(values.slice(i + 1).match(/^\d+/)?.[0]) === index) return position;
  }
  return -1;
}

export function resolveParameterField(sql: string, index: number): QueryField {
  const insert = sql.match(INSERT_HEAD);
  if (insert) {
    const columns = insert[2].split(',').map((name) => name.trim().replace(/"/g, ''));
    const position = valuesPosition(sql.slice((insert.index ?? 0) + insert[0].length), index);
    if (position >= 0 && columns[position]) return { table: insert[1], column: columns[position] };
  }
  const table = insert?.[1] ?? sql.match(UPDATE_HEAD)?.[1];
  const compared = sql.match(
    new RegExp(`"([^"]+)"\\s*(?:=|!=|<>|<=|>=|<|>|in|like|ilike)\\s*[^"]*?\\$${index}(?!\\d)`, 'i'),
  );
  return { table, column: compared?.[1] };
}

export function annotateRejectedParameter(error: unknown, query: RejectedQuery): void {
  if (!error || typeof error !== 'object') return;
  const target = error as { code?: unknown; message?: unknown; where?: unknown; table?: string; column?: string };
  if (target.code !== '22P02' || target.column) return;
  const index = rejectedParameterIndex(target, query.parameters);
  if (index <= 0) return;
  const field = resolveParameterField(query.sql, index);
  if (!field.column) return;
  target.column = field.column;
  if (!target.table && field.table) target.table = field.table;
}

export function logKyselyQueryError(event: { level: string; error?: unknown; query: RejectedQuery }): void {
  if (event.level !== 'error') return;
  annotateRejectedParameter(event.error, event.query);
  console.error('Kysely query error', event.error);
}
