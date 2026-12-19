/*
 * Customer subledger single-owner guard (Axis B).
 *
 * THE RULE: a customer balance move and its customer_ledger row are
 * written by ONE owner — applyCustomerSubledgerEntry /
 * recordCustomerLedgerEntry in
 * backend/src/common/utils/partner-ledger-writer.ts — inside the
 * caller's transaction. Every other direct write to
 * customers.balance or customer_ledger is a bypass: it can move the
 * balance without the ledger row (or the reverse), use a different
 * rounding, or skip the tenant scope, and the GL-vs-subledger
 * equality then breaks silently.
 *
 * WHAT THIS PINS: an AST scan (TypeScript compiler, so comments,
 * strings and regex literals cannot confuse it) of every
 * backend/src file except database/migrations, counting per file:
 *   balance — direct writes to customers.balance:
 *     updateTable('customers').set({ balance: ... }) (incl.
 *     .set('balance', ...) and spread sets), insertInto('customers')
 *     with a non-zero balance value (creation with balance: 0 is
 *     not a subledger move and is not counted), deleteFrom
 *     ('customers'), raw SQL UPDATE customers ... SET balance =,
 *     INSERT INTO customers (... balance ...), DELETE FROM
 *     customers, and the dynamic equivalents below.
 *   ledger — direct writes to customer_ledger: insertInto /
 *     updateTable / deleteFrom('customer_ledger') and raw SQL
 *     INSERT INTO / UPDATE / DELETE FROM customer_ledger.
 *   dynamic — unresolved dynamic-table writers (raw SQL
 *     `insert into ${sql.table(x)}`, deleteFrom(someVar), ...):
 *     generic copy/wipe/restore machinery that CAN write both
 *     tables. Each site is pinned so a new one is reviewed, never
 *     silently added.
 * Dynamic table-name construction is resolved in-file: ternary /
 * variable assignment (`const t = c ? 'customers' : 'suppliers'`),
 * template and concatenation construction (`customer_${x}`,
 * 'customer_' + x), and sql.table()/sql.id() wrappers. A dynamic
 * writer whose table cannot be resolved but which sets a balance
 * key counts as a balance writer (fail-closed); one inserting
 * customer_id/balance_after keys counts as a ledger writer.
 * Resolved non-customer tables (inventory_batches, suppliers,
 * kysely_migration, ...) are not counted. store_credit_balance and
 * loyalty_points are different balances and are not counted.
 *
 * Pins are EXACT and shrink-only: routing a bypass through the
 * canonical writer must lower its pin in the same change — a stale
 * pin (actual below pinned) fails, and any growth or unpinned file
 * fails. When a pin reaches zero, delete the entry.
 */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

const SRC_ROOT = path.resolve(__dirname, '../../src');
const REPO_ROOT = path.resolve(__dirname, '../../..');

interface Counts {
  balance: number;
  ledger: number;
  dynamic: number;
}

type PossibleTable = 'customers' | 'customer_ledger' | 'other' | 'unknown';

const CANONICAL = 'backend/src/common/utils/partner-ledger-writer.ts';

/*
 * Exact pins. Categories:
 * - canonical: the single owner.
 * - bypass: business writers still splitting balance/ledger (or
 *   writing one side only); route via applyCustomerSubledgerEntry
 *   and shrink the pin. Listed in the Axis B report as remaining.
 * - admin: demo seed/wipe machinery.
 * - legacy: one-off legacy data migration entities.
 * - dynamic: generic transfer/backup/purge machinery.
 */
const PINNED: Record<string, Counts> = {
  // canonical owner: applyCustomerSubledgerEntry balance + recordCustomerLedgerEntry ledger
  [CANONICAL]: { balance: 1, ledger: 1, dynamic: 0 },
  // legacy one-off migration entities
  'backend/src/database/legacy-migration/entities/parties.migration.ts': { balance: 1, ledger: 0, dynamic: 0 },
  'backend/src/database/legacy-migration/entities/transactions.migration.ts': { balance: 0, ledger: 1, dynamic: 0 },
  // bypass: withholding-tax syncs partner balance + ledger by hand (dynamic ternary table)
  'backend/src/modules/accounting/services/withholding-tax.service.ts': { balance: 1, ledger: 1, dynamic: 0 },
  // bypass: van / delivery-reps balance moves (ledger via canonical record, balance by hand)
  'backend/src/modules/delivery-reps/services/van-collections-and-swaps/approve-damaged-swap.slice.ts': {
    balance: 1,
    ledger: 0,
    dynamic: 0,
  },
  'backend/src/modules/delivery-reps/services/van-collections-and-swaps/record-field-collection.slice.ts': {
    balance: 1,
    ledger: 0,
    dynamic: 0,
  },
  'backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts': {
    balance: 2,
    ledger: 0,
    dynamic: 0,
  },
  'backend/src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts': {
    balance: 1,
    ledger: 0,
    dynamic: 0,
  },
  // bypass: import preorders balance move
  'backend/src/modules/import-sales/services/import-container-preorders.service.ts': {
    balance: 1,
    ledger: 0,
    dynamic: 0,
  },
  // reviewed spread: customer creation values({ balance: 0, ...tenantFields }) —
  // the spread is uninspectable here, so it is pinned fail-closed.
  'backend/src/modules/partners/partners/customer-crud.slice.ts': { balance: 1, ledger: 0, dynamic: 0 },
  // bypass: opening balances set the balance absolutely by hand
  'backend/src/modules/partners/partners/customer-opening-balances.slice.ts': { balance: 1, ledger: 0, dynamic: 0 },
  'backend/src/modules/settings/services/settings-import/settings-import-opening-balances.ts': {
    balance: 1,
    ledger: 0,
    dynamic: 0,
  },
  // bypass: returns helper writes ledger then balance by hand
  'backend/src/modules/returns/returns-write-helpers.service.ts': { balance: 1, ledger: 0, dynamic: 0 },
  // bypass: sales finance balance moves (POS core; route carefully)
  'backend/src/modules/sales/services/sales-finance.service.ts': { balance: 3, ledger: 0, dynamic: 0 },
  // bypass: admin reconcile rewrites balance from ledger sum (dynamic partner table)
  'backend/src/modules/settings/services/settings-admin.service.ts': { balance: 1, ledger: 0, dynamic: 0 },
  // reviewed spread: import creation values({ ...payload, balance: 0, ...tenantFields })
  'backend/src/modules/settings/services/settings-import/settings-import-customers.ts': {
    balance: 1,
    ledger: 0,
    dynamic: 0,
  },
  // admin demo machinery
  'backend/src/modules/settings/services/demo-data/settings-demo-data-clear.ts': { balance: 1, ledger: 0, dynamic: 0 },
  'backend/src/modules/settings/services/demo-data/settings-demo-data-seed.ts': { balance: 1, ledger: 0, dynamic: 0 },
  'backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts': { balance: 1, ledger: 1, dynamic: 0 },
  // dynamic generic machinery (can write both tables; reviewed sites only)
  'backend/src/core/tenant-transfer/tenant-package.ts': { balance: 0, ledger: 0, dynamic: 3 },
  'backend/src/modules/hr/services/hr-leave.service.ts': { balance: 0, ledger: 0, dynamic: 3 },
  'backend/src/modules/saas-admin/saas-admin/saas-admin-lifecycle.ts': { balance: 0, ledger: 0, dynamic: 2 },
  'backend/src/modules/settings/services/settings-backup.service.ts': { balance: 0, ledger: 0, dynamic: 6 },
  'backend/src/modules/settings/services/settings-import/settings-import-guards.ts': {
    balance: 0,
    ledger: 0,
    dynamic: 1,
  },
};

/** Files routed through the canonical writer in Axis B: must stay at zero. */
const ROUTED_ZERO = [
  'backend/src/modules/purchases/services/purchases-finance.service.ts',
  'backend/src/modules/accounting/services/pdc-cheques/sync-sub-ledgers.slice.ts',
  'backend/src/modules/accounting/partner-subledger.ts',
  'backend/src/modules/maritime-freight/maritime-freight-invoicing.service.ts',
];

function literalFragments(node: ts.Node, out: string[]): void {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text);
    return;
  }
  if (ts.isTemplateExpression(node)) {
    out.push(node.head.text);
    for (const span of node.templateSpans) out.push(span.literal.text);
    return;
  }
  node.forEachChild((child) => literalFragments(child, out));
}

function tablesFromLiteralText(text: string, into: Set<PossibleTable>): void {
  const table = text.trim().split(/\s+/)[0]?.replace(/["`]/g, '');
  if (table === 'customers') into.add('customers');
  else if (table === 'customer_ledger') into.add('customer_ledger');
  else if (/^[A-Za-z_][\w]*$/.test(table || '')) into.add('other');
}

class SourceScanner {
  private readonly assignments = new Map<string, Set<PossibleTable>>();
  private readonly objectAssignments = new Map<string, ts.ObjectLiteralExpression[]>();
  private readonly parents = new Map<ts.Node, ts.Node>();
  readonly counts: Counts = { balance: 0, ledger: 0, dynamic: 0 };

  constructor(private readonly sourceFile: ts.SourceFile) {
    const walk = (node: ts.Node): void => {
      node.forEachChild((child) => {
        this.parents.set(child, node);
        walk(child);
      });
    };
    walk(sourceFile);
    this.collectAssignments(sourceFile);
  }

  private collectAssignments(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      this.mergeAssignment(node.name.text, this.possibleTables(node.initializer, new Set()));
      if (ts.isObjectLiteralExpression(node.initializer)) {
        const list = this.objectAssignments.get(node.name.text) || [];
        list.push(node.initializer);
        this.objectAssignments.set(node.name.text, list);
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      this.mergeAssignment(node.left.text, this.possibleTables(node.right, new Set()));
    }
    node.forEachChild((child) => this.collectAssignments(child));
  }

  private mergeAssignment(name: string, tables: Set<PossibleTable>): void {
    const existing = this.assignments.get(name) || new Set<PossibleTable>();
    for (const table of tables) existing.add(table);
    this.assignments.set(name, existing);
  }

  /** Which of customers / customer_ledger / other / unknown can this expression name? */
  possibleTables(node: ts.Node, seen: Set<string>): Set<PossibleTable> {
    const out = new Set<PossibleTable>();
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      tablesFromLiteralText(node.text, out);
      if (out.size === 0) out.add('unknown');
      return out;
    }
    if (ts.isTemplateExpression(node)) {
      const fragments: string[] = [];
      literalFragments(node, fragments);
      const joined = fragments.join('§');
      if (joined.includes('customer_ledger') || /customer_?§.*ledger/.test(joined)) out.add('customer_ledger');
      if (joined.includes('customers')) out.add('customers');
      if (out.size === 0 && joined.includes('customer')) {
        // `customer_${x}` can construct either table: fail closed.
        out.add('customers');
        out.add('customer_ledger');
      }
      if (out.size === 0) out.add('unknown');
      return out;
    }
    if (ts.isIdentifier(node)) {
      if (seen.has(node.text)) return new Set<PossibleTable>(['unknown']);
      seen.add(node.text);
      const assigned = this.assignments.get(node.text);
      if (!assigned || assigned.size === 0) return new Set<PossibleTable>(['unknown']);
      return new Set(assigned);
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      return this.possibleTables(node.expression, seen);
    }
    if (ts.isConditionalExpression(node)) {
      for (const table of this.possibleTables(node.whenTrue, seen)) out.add(table);
      for (const table of this.possibleTables(node.whenFalse, seen)) out.add(table);
      return out;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const fragments: string[] = [];
      literalFragments(node, fragments);
      const joined = fragments.join('§');
      if (joined.includes('customer_ledger') || /customer_?§.*ledger/.test(joined)) out.add('customer_ledger');
      if (joined.includes('customers')) out.add('customers');
      if (out.size === 0 && joined.includes('customer')) {
        out.add('customers');
        out.add('customer_ledger');
      }
      if (out.size > 0) return out;
      for (const table of this.possibleTables(node.left, seen)) out.add(table);
      for (const table of this.possibleTables(node.right, seen)) out.add(table);
      return out;
    }
    if (ts.isCallExpression(node)) {
      // sql.table(x) / sql.id(schema, 'name') / sql.raw(...)
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && ['table', 'id', 'raw'].includes(callee.name.text)) {
        for (const arg of node.arguments) {
          for (const table of this.possibleTables(arg, seen)) out.add(table);
        }
        // sql.id(schema, 'kysely_migration'): a resolved non-customer
        // name wins over the unresolved schema argument.
        if (out.has('other') && !out.has('customers') && !out.has('customer_ledger')) {
          return new Set<PossibleTable>(['other']);
        }
        if (out.size === 0) out.add('unknown');
        return out;
      }
      return new Set<PossibleTable>(['unknown']);
    }
    return new Set<PossibleTable>(['unknown']);
  }

  /** set/values object arguments chained onto a Kysely write call. */
  private chainedWriteObjects(call: ts.CallExpression): { objects: ts.ObjectLiteralExpression[]; setKeys: string[] } {
    const objects: ts.ObjectLiteralExpression[] = [];
    const setKeys: string[] = [];
    let current: ts.Node = call;
    for (;;) {
      const parent = this.parents.get(current);
      if (!parent || !ts.isPropertyAccessExpression(parent) || parent.expression !== current) break;
      const grandparent = this.parents.get(parent);
      if (!grandparent || !ts.isCallExpression(grandparent) || grandparent.expression !== parent) break;
      const method = parent.name.text;
      if (method === 'set' || method === 'values') {
        let arg: ts.Expression | undefined = grandparent.arguments[0];
        while (arg && (ts.isAsExpression(arg) || ts.isParenthesizedExpression(arg))) arg = arg.expression;
        if (arg && ts.isObjectLiteralExpression(arg)) objects.push(arg);
        else if (arg && ts.isArrayLiteralExpression(arg)) {
          for (const element of arg.elements) {
            if (ts.isObjectLiteralExpression(element)) objects.push(element);
          }
        } else if (arg && ts.isIdentifier(arg) && this.objectAssignments.has(arg.text)) {
          objects.push(...(this.objectAssignments.get(arg.text) || []));
        } else if (method === 'set' && arg && ts.isStringLiteral(arg)) {
          setKeys.push(arg.text);
        } else if (arg) {
          // .set(someObject) / .values(rows): keys unknowable here.
          setKeys.push('__spread__');
        }
      }
      current = grandparent;
    }
    return { objects, setKeys };
  }

  private objectKeys(objects: ts.ObjectLiteralExpression[]): Map<string, ts.Expression | null> {
    const keys = new Map<string, ts.Expression | null>();
    const collect = (object: ts.ObjectLiteralExpression): void => {
      for (const property of object.properties) {
        if (ts.isSpreadAssignment(property)) {
          // ...(cond ? { price_list_id: x } : {}) is inspectable;
          // ...someObject is not, and stays fail-closed.
          let spread: ts.Expression = property.expression;
          while (ts.isParenthesizedExpression(spread) || ts.isAsExpression(spread)) spread = spread.expression;
          if (ts.isObjectLiteralExpression(spread)) collect(spread);
          else if (ts.isIdentifier(spread) && this.objectAssignments.has(spread.text)) {
            for (const object of this.objectAssignments.get(spread.text) || []) collect(object);
          } else if (ts.isConditionalExpression(spread)) {
            if (ts.isObjectLiteralExpression(spread.whenTrue)) collect(spread.whenTrue);
            else keys.set('__spread__', null);
            if (ts.isObjectLiteralExpression(spread.whenFalse)) collect(spread.whenFalse);
            else keys.set('__spread__', null);
          } else keys.set('__spread__', null);
        } else if (property.name) {
          const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : '';
          if (name) keys.set(name, ts.isPropertyAssignment(property) ? property.initializer : null);
        }
      }
    };
    for (const object of objects) collect(object);
    return keys;
  }

  private isZeroLiteral(node: ts.Expression | null | undefined): boolean {
    return !!node && ts.isNumericLiteral(node) && Number(node.text) === 0;
  }

  private scanKyselyCall(call: ts.CallExpression, op: string): void {
    const tableArg = call.arguments[0];
    if (!tableArg) return;
    const tables = this.possibleTables(tableArg, new Set());
    const { objects, setKeys } = this.chainedWriteObjects(call);
    const keys = this.objectKeys(objects);
    const hasBalanceKey = keys.has('balance') || setKeys.includes('balance');
    const hasSpread = keys.has('__spread__') || setKeys.includes('__spread__');
    const hasLedgerKeys = keys.has('customer_id') || keys.has('balance_after');

    if (tables.has('customer_ledger')) this.counts.ledger += 1;
    if (tables.has('customers')) {
      if (op === 'deleteFrom') this.counts.balance += 1;
      else if (op === 'updateTable' && (hasBalanceKey || hasSpread)) this.counts.balance += 1;
      else if (op === 'insertInto' && (hasSpread || (hasBalanceKey && !this.isZeroLiteral(keys.get('balance'))))) {
        this.counts.balance += 1;
      }
    }
    if (!tables.has('customers') && !tables.has('customer_ledger') && tables.has('unknown')) {
      // Unresolved dynamic table: fail closed by the shape of the write.
      if (op === 'updateTable' && (hasBalanceKey || hasSpread)) this.counts.balance += 1;
      else if (op === 'insertInto' && hasLedgerKeys) this.counts.ledger += 1;
      else if (op === 'insertInto' && hasBalanceKey && !this.isZeroLiteral(keys.get('balance'))) {
        this.counts.balance += 1;
      } else this.counts.dynamic += 1;
    }
  }

  private scanRawSql(node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression): void {
    let text: string;
    const placeholders: ts.Expression[] = [];
    if (ts.isTemplateExpression(node)) {
      text = node.head.text;
      for (const span of node.templateSpans) {
        text += `\uE000${placeholders.length}\uE001${span.literal.text}`;
        placeholders.push(span.expression);
      }
    } else {
      text = node.text;
    }
    if (!/\b(insert\s+into|update|delete\s+from)\b/i.test(text)) return;

    const countDynamicPlaceholder = (index: number, verb: string, rest: string): void => {
      const tables = this.possibleTables(placeholders[index], new Set());
      if (tables.has('customer_ledger')) this.counts.ledger += 1;
      if (tables.has('customers')) {
        if (verb !== 'update' || /(?<![\w$])balance\s*=/i.test(rest)) this.counts.balance += 1;
      }
      if (!tables.has('customers') && !tables.has('customer_ledger') && tables.has('unknown')) {
        this.counts.dynamic += 1;
      }
    };

    for (const match of text.matchAll(/\binsert\s+into\s+"?(customer_ledger)"?\b/gi)) {
      void match;
      this.counts.ledger += 1;
    }
    for (const match of text.matchAll(/\b(?:update|delete\s+from)\s+"?(customer_ledger)"?\b/gi)) {
      void match;
      this.counts.ledger += 1;
    }
    for (const match of text.matchAll(/\bdelete\s+from\s+"?customers"?\b/gi)) {
      void match;
      this.counts.balance += 1;
    }
    for (const match of text.matchAll(/\bupdate\s+"?customers"?(?:\s+(?:as\s+)?[A-Za-z_]\w*)?\s+set\b([^;]*)/gi)) {
      if (/(?<![\w$])balance\s*=/i.test(match[1])) this.counts.balance += 1;
    }
    for (const match of text.matchAll(/\binsert\s+into\s+"?customers"?\s*(?:\(([^)]*)\))?/gi)) {
      const columns = match[1];
      if (columns === undefined || /(?<![\w$])balance(?![\w$])/i.test(columns)) this.counts.balance += 1;
    }
    for (const match of text.matchAll(/\b(insert\s+into|delete\s+from|update)\s+\uE000(\d+)\uE001([^;]*)/gi)) {
      const verb = match[1].toLowerCase().startsWith('insert')
        ? 'insert'
        : match[1].toLowerCase().startsWith('delete')
          ? 'delete'
          : 'update';
      countDynamicPlaceholder(Number(match[2]), verb, match[3] || '');
    }
  }

  scan(): Counts {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if (method === 'insertInto' || method === 'updateTable' || method === 'deleteFrom') {
          this.scanKyselyCall(node, method);
        }
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
        // Only scan literals that can be SQL text, not table-name args
        // already counted through the Kysely call above.
        const parent = this.parents.get(node);
        const isTableArg =
          parent &&
          ts.isCallExpression(parent) &&
          parent.arguments[0] === node &&
          ts.isPropertyAccessExpression(parent.expression);
        if (!isTableArg) this.scanRawSql(node);
      }
      node.forEachChild(visit);
    };
    visit(this.sourceFile);
    return this.counts;
  }
}

function scanSource(source: string): Counts {
  const sourceFile = ts.createSourceFile('probe.ts', source, ts.ScriptTarget.Latest, true);
  return new SourceScanner(sourceFile).scan();
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full === path.join(SRC_ROOT, 'database', 'migrations')) continue;
      out.push(...listSourceFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function main(): void {
  // Fail-first self-tests: every evasion shape must be caught, and
  // non-writes must not be counted.
  const probes: Array<[string, string, Counts]> = [
    [
      'literal ledger insert',
      `await trx.insertInto('customer_ledger').values({ amount: 1 }).execute();`,
      { balance: 0, ledger: 1, dynamic: 0 },
    ],
    [
      'literal balance update',
      `await trx.updateTable('customers').set({ balance: 5 }).execute();`,
      { balance: 1, ledger: 0, dynamic: 0 },
    ],
    [
      'set balance key form',
      `await trx.updateTable('customers').set('balance', 5).execute();`,
      { balance: 1, ledger: 0, dynamic: 0 },
    ],
    [
      'store credit is not balance',
      `await trx.updateTable('customers').set({ store_credit_balance: 5, loyalty_points: 2 }).execute();`,
      { balance: 0, ledger: 0, dynamic: 0 },
    ],
    [
      'creation balance zero',
      `await trx.insertInto('customers').values({ name: 'x', balance: 0 }).execute();`,
      { balance: 0, ledger: 0, dynamic: 0 },
    ],
    [
      'creation balance nonzero',
      `await trx.insertInto('customers').values({ name: 'x', balance: opening }).execute();`,
      { balance: 1, ledger: 0, dynamic: 0 },
    ],
    [
      'dynamic ternary variable',
      `const t = c ? 'customers' : 'suppliers'; await trx.updateTable(t).set({ balance: 1 }).execute();`,
      { balance: 1, ledger: 0, dynamic: 0 },
    ],
    [
      'dynamic ternary ledger arg',
      `await trx.insertInto(c ? 'supplier_ledger' : 'customer_ledger').values({}).execute();`,
      { balance: 0, ledger: 1, dynamic: 0 },
    ],
    [
      'template construction',
      'await trx.updateTable(`customer_${kind}`).set({ balance: 1 }).execute();',
      { balance: 1, ledger: 1, dynamic: 0 },
    ],
    [
      'concat construction',
      `await trx.deleteFrom('customer_' + 'ledger').execute();`,
      { balance: 0, ledger: 1, dynamic: 0 },
    ],
    [
      'unresolved balance writer',
      `await trx.updateTable(table).set({ balance: 1 }).execute();`,
      { balance: 1, ledger: 0, dynamic: 0 },
    ],
    [
      'unresolved ledger-shaped insert',
      `await trx.insertInto(table).values({ customer_id: 1, balance_after: 2 }).execute();`,
      { balance: 0, ledger: 1, dynamic: 0 },
    ],
    ['unresolved generic writer', `await trx.deleteFrom(table).execute();`, { balance: 0, ledger: 0, dynamic: 1 }],
    [
      'resolved other table',
      `const t = c ? 'inventory_batches' : 'pharmacy_batches'; await trx.updateTable(t).set({ quantity: 1 }).execute();`,
      { balance: 0, ledger: 0, dynamic: 0 },
    ],
    [
      'raw sql ledger insert',
      'await sql`INSERT INTO customer_ledger (amount) VALUES (1)`.execute(trx);',
      { balance: 0, ledger: 1, dynamic: 0 },
    ],
    [
      'raw sql balance update',
      'await sql`UPDATE customers SET balance = balance + 1 WHERE id = 2`.execute(trx);',
      { balance: 1, ledger: 0, dynamic: 0 },
    ],
    [
      'raw sql non-balance update',
      'await sql`UPDATE customers SET is_credit_blocked = true`.execute(trx);',
      { balance: 0, ledger: 0, dynamic: 0 },
    ],
    [
      'raw sql dynamic table',
      'await sql`DELETE FROM ${sql.table(name)} WHERE tenant_id = 1`.execute(trx);',
      { balance: 0, ledger: 0, dynamic: 1 },
    ],
    [
      'raw sql resolved other',
      "await sql`DELETE FROM ${sql.id(schema, 'kysely_migration')}`.execute(trx);",
      { balance: 0, ledger: 0, dynamic: 0 },
    ],
    [
      'conditional spread without balance',
      `await trx.updateTable('customers').set({ name, ...(x !== undefined ? { price_list_id: x } : {}) }).execute();`,
      { balance: 0, ledger: 0, dynamic: 0 },
    ],
    [
      'uninspectable spread is fail-closed',
      `await trx.updateTable('customers').set({ name, ...fields }).execute();`,
      { balance: 1, ledger: 0, dynamic: 0 },
    ],
    [
      'comment is not a write',
      `// trx.insertInto('customer_ledger')\nconst x = 1;`,
      { balance: 0, ledger: 0, dynamic: 0 },
    ],
    [
      'read is not a write',
      `await trx.selectFrom('customer_ledger').selectAll().execute();`,
      { balance: 0, ledger: 0, dynamic: 0 },
    ],
  ];
  for (const [name, source, expected] of probes) {
    assert.deepEqual(scanSource(source), expected, `scanner probe failed: ${name}`);
  }

  const actual = new Map<string, Counts>();
  for (const file of listSourceFiles(SRC_ROOT)) {
    const sourceFile = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const counts = new SourceScanner(sourceFile).scan();
    if (counts.balance || counts.ledger || counts.dynamic) {
      actual.set(path.relative(REPO_ROOT, file).split(path.sep).join('/'), counts);
    }
  }

  // Floor sanity: a broken scanner must never pass vacuously.
  const totals = [...actual.values()].reduce(
    (sum, c) => ({ balance: sum.balance + c.balance, ledger: sum.ledger + c.ledger, dynamic: sum.dynamic + c.dynamic }),
    { balance: 0, ledger: 0, dynamic: 0 },
  );
  assert.ok(
    totals.balance >= 10 && totals.ledger >= 3 && totals.dynamic >= 10,
    `scanner totals suspiciously low: ${JSON.stringify(totals)}`,
  );
  assert.deepEqual(
    actual.get(CANONICAL),
    { balance: 1, ledger: 1, dynamic: 0 },
    'canonical owner must hold exactly one balance + one ledger write site',
  );
  for (const routed of ROUTED_ZERO) {
    assert.ok(
      !actual.has(routed),
      `${routed} must write through the canonical subledger writer, found ${JSON.stringify(actual.get(routed))}`,
    );
  }

  const files = new Set([...Object.keys(PINNED), ...actual.keys()]);
  for (const file of [...files].sort()) {
    const pinned = PINNED[file];
    const found = actual.get(file);
    assert.ok(
      pinned,
      `unpinned direct customer-subledger writer: ${file} ${JSON.stringify(found)} — route it through applyCustomerSubledgerEntry or pin it with a reviewed reason`,
    );
    assert.ok(found, `stale pin: ${file} no longer writes directly — delete its pin (shrink-only ratchet)`);
    for (const dimension of ['balance', 'ledger', 'dynamic'] as const) {
      assert.ok(
        found[dimension] <= pinned[dimension],
        `${file} ${dimension} writes grew: ${found[dimension]} > pinned ${pinned[dimension]} — route through the canonical writer`,
      );
      assert.ok(
        found[dimension] >= pinned[dimension],
        `stale pin: ${file} ${dimension} is ${found[dimension]} < pinned ${pinned[dimension]} — shrink the pin in the same change that routed the writer`,
      );
    }
  }

  console.log(
    `customer subledger single-owner guard passed (balance=${totals.balance}, ledger=${totals.ledger}, dynamic=${totals.dynamic}, files=${actual.size})`,
  );
}

main();
