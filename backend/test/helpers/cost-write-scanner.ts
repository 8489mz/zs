/**
 * Finds every write of a column that values stock: products.cost_price,
 * product_serials.cost_price, the batch unit_cost and the import lot
 * unit_landed_cost_egp. Covers Kysely insert/update chains, the batch
 * row helpers, objects built before the call, `x.cost_price = ...`
 * assignments and raw SQL.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

export const VALUATION_COLUMNS: Record<string, string> = {
  products: 'cost_price',
  product_serials: 'cost_price',
  inventory_batches: 'unit_cost',
  pharmacy_batches: 'unit_cost',
  import_inventory_lots: 'unit_landed_cost_egp',
};

export type CostWriteSite = { file: string; line: number; table: string };

const BUILDER_CALL = /^(insertInto|updateTable)$/;
const ROW_HELPER_CALL = /^(insert|update)BatchRow\w*$/;
/** Column names that are only ever a valuation column: a bare assignment counts. */
const ASSIGNED_COLUMN = /^(cost_price|unit_landed_cost_egp)$/;
const RAW_SQL = new RegExp(`(UPDATE|INSERT INTO)\\s+(${Object.keys(VALUATION_COLUMNS).join('|')})\\b`, 'gi');

function propertyName(node: ts.ObjectLiteralElementLike): string {
  if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
    return node.name.getText().replace(/['"]/g, '');
  }
  return '';
}

export function scanCostWriteSource(file: string, source: string): CostWriteSite[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const sites: CostWriteSite[] = [];
  const add = (node: ts.Node, table: string): void => {
    const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    if (!sites.some((s) => s.line === line && s.table === table)) sites.push({ file, line, table });
  };

  const declarations = new Map<string, ts.Expression[]>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      declarations.set(node.name.text, [...(declarations.get(node.name.text) || []), node.initializer]);
    }
    ts.forEachChild(node, collect);
  };
  collect(tree);

  /** Object properties writing `column` inside the written value, following local variables. */
  const scanValue = (value: ts.Node, column: string, table: string, seen: Set<string>): void => {
    const walk = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        for (const property of node.properties) if (propertyName(property) === column) add(property, table);
      }
      if (ts.isIdentifier(node) && !seen.has(node.text)) {
        const parent = node.parent;
        const isValue = !(ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent));
        if (isValue) {
          seen.add(node.text);
          for (const initializer of declarations.get(node.text) || []) scanValue(initializer, column, table, seen);
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(value);
  };

  const tableOfChain = (node: ts.Expression): string | null => {
    let current: ts.Expression = node;
    while (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current)) {
      if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
        const [first] = current.arguments;
        if (BUILDER_CALL.test(current.expression.name.text) && first && ts.isStringLiteralLike(first)) {
          return first.text;
        }
      }
      current = current.expression;
    }
    return null;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && /^(values|set)$/.test(callee.name.text)) {
        const table = tableOfChain(callee.expression);
        const column = table ? VALUATION_COLUMNS[table] : undefined;
        if (table && column) for (const arg of node.arguments) scanValue(arg, column, table, new Set());
      }
      if (ts.isIdentifier(callee) && ROW_HELPER_CALL.test(callee.text)) {
        const name = node.arguments[1];
        // A table named by a variable is one of the two batch tables.
        const table = name && ts.isStringLiteralLike(name) ? name.text : 'batch';
        const column = table === 'batch' ? 'unit_cost' : VALUATION_COLUMNS[table];
        if (column) scanValue(node.arguments[node.arguments.length - 1], column, table, new Set());
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      ASSIGNED_COLUMN.test(node.left.name.text)
    ) {
      add(node, 'assigned');
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = node.getText();
      for (const match of text.matchAll(RAW_SQL)) {
        const table = match[2].toLowerCase();
        if (text.includes(VALUATION_COLUMNS[table])) add(node, table);
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return sites;
}

export function scanCostWriteTree(root: string, relativeTo: string): CostWriteSite[] {
  const sites: CostWriteSite[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!/^(migrations|legacy-migration)$/.test(entry.name)) walk(full);
      } else if (entry.name.endsWith('.ts') && !/\.(spec|test)\.ts$|\.d\.ts$/.test(entry.name)) {
        const file = path.relative(relativeTo, full).replace(/\\/g, '/');
        sites.push(...scanCostWriteSource(file, fs.readFileSync(full, 'utf8')));
      }
    }
  };
  walk(root);
  return sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
