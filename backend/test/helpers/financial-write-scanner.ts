/*
 * AST scanner for direct writes to the supplier subledger, treasury and
 * journal tables. Returns one signature per write site, e.g.
 *   "insert supplier_ledger"
 *   "update journal_entries {entry_no}"
 *   "update suppliers {balance,updated_at}"
 *   "delete treasury_transactions"
 *   "dynamic delete"            (table name not resolvable in-file)
 * Uses the TypeScript compiler, so comments and unrelated strings cannot
 * confuse it. Covers Kysely calls and raw SQL literals.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

export const SRC_ROOT = path.resolve(__dirname, '../../src');
export const REPO_ROOT = path.resolve(__dirname, '../../..');

export const GUARDED_TABLES = [
  'suppliers',
  'supplier_ledger',
  'treasury_transactions',
  'journal_entries',
  'journal_entry_lines',
] as const;

const OPS: Record<string, 'insert' | 'update' | 'delete'> = {
  insertInto: 'insert',
  updateTable: 'update',
  deleteFrom: 'delete',
  replaceInto: 'insert',
  mergeInto: 'update',
};

/** Table name from a literal; aliases and schema prefixes are stripped. */
function literalTable(text: string): string {
  const head = text.trim().split(/\s+/)[0] || '';
  return head.replace(/["`]/g, '').replace(/^public\./, '');
}

export type WriteOp = 'insert' | 'update' | 'delete';
/** Column name -> its initializer when known. The key '...' means "opaque". */
export type WriteKeys = Map<string, ts.Expression | null>;
/** Turns one write into its signature, or null when the guard does not care. */
export type Classify = (op: WriteOp, table: string, keys: WriteKeys) => string | null;

const shown = (keys: WriteKeys) => `{${[...keys.keys()].sort().join(',')}}`;

/** Supplier subledger, treasury and journal writes. */
const financialWrites: Classify = (op, table, keys) => {
  if (table === '?') return op === 'update' ? `dynamic update ${shown(keys)}` : `dynamic ${op}`;
  if (!(GUARDED_TABLES as readonly string[]).includes(table)) return null;
  if (table === 'suppliers') {
    // Only balance moves matter; profile edits are not counted.
    const balance = keys.get('balance');
    if (op === 'update' && !keys.has('balance') && !keys.has('...')) return null;
    if (op === 'insert') {
      if (!keys.has('balance') && !keys.has('...')) return null;
      // The signature records whether creation starts at a literal zero.
      const zero = !!balance && ts.isNumericLiteral(balance) && Number(balance.text) === 0;
      return `insert suppliers balance=${zero ? '0' : '?'}`;
    }
  }
  return op === 'update' ? `update ${table} ${shown(keys)}` : `${op} ${table}`;
};

class Scanner {
  private readonly parents = new Map<ts.Node, ts.Node>();
  private readonly values = new Map<string, ts.Expression[]>();
  private readonly extraKeys = new Map<string, Set<string>>();
  readonly sites: string[] = [];

  constructor(
    private readonly sourceFile: ts.SourceFile,
    private readonly classify: Classify,
  ) {
    const walk = (node: ts.Node): void => {
      this.collect(node);
      node.forEachChild((child) => {
        this.parents.set(child, node);
        walk(child);
      });
    };
    walk(sourceFile);
  }

  private collect(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      this.addValue(node.name.text, node.initializer);
    }
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
    const left = node.left;
    if (ts.isIdentifier(left)) this.addValue(left.text, node.right);
    // patch.column = x / patch['column'] = x
    else if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression)) {
      this.addKey(left.expression.text, left.name.text);
    } else if (ts.isElementAccessExpression(left) && ts.isIdentifier(left.expression)) {
      const arg = left.argumentExpression;
      this.addKey(left.expression.text, ts.isStringLiteral(arg) ? arg.text : '...');
    }
  }

  private addValue(name: string, value: ts.Expression): void {
    this.values.set(name, [...(this.values.get(name) || []), value]);
  }

  private addKey(name: string, key: string): void {
    const keys = this.extraKeys.get(name) || new Set<string>();
    keys.add(key);
    this.extraKeys.set(name, keys);
  }

  private unwrap(node: ts.Expression): ts.Expression {
    while (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      node = node.expression;
    }
    return node;
  }

  /** Every table name the expression can resolve to; '?' when unknown. */
  private tables(input: ts.Expression, seen = new Set<string>()): Set<string> {
    const node = this.unwrap(input);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return new Set([literalTable(node.text)]);
    if (ts.isConditionalExpression(node)) {
      return new Set([...this.tables(node.whenTrue, seen), ...this.tables(node.whenFalse, seen)]);
    }
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      seen.add(node.text);
      const assigned = this.values.get(node.text);
      if (assigned) return new Set(assigned.flatMap((value) => [...this.tables(value, seen)]));
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (['table', 'id', 'raw'].includes(node.expression.name.text) && node.arguments.length) {
        return this.tables(node.arguments[node.arguments.length - 1], seen);
      }
    }
    return new Set(['?']);
  }

  /** Column names named by a .set()/.values() argument; '...' when opaque. */
  private keys(input: ts.Expression, seen = new Set<string>()): Map<string, ts.Expression | null> {
    const node = this.unwrap(input);
    const out = new Map<string, ts.Expression | null>();
    const merge = (other: Map<string, ts.Expression | null>) => other.forEach((v, k) => out.set(k, v));
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) merge(this.keys(property.expression, seen));
        else if (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
          out.set(property.name.text, ts.isPropertyAssignment(property) ? property.initializer : null);
        } else out.set('...', null);
      }
    } else if (ts.isConditionalExpression(node)) {
      merge(this.keys(node.whenTrue, seen));
      merge(this.keys(node.whenFalse, seen));
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) merge(this.keys(element, seen));
    } else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      merge(this.keys(node.body, seen));
    } else if (ts.isIdentifier(node) && this.values.has(node.text) && !seen.has(node.text)) {
      seen.add(node.text);
      for (const value of this.values.get(node.text) || []) merge(this.keys(value, seen));
      for (const key of this.extraKeys.get(node.text) || []) out.set(key, null);
    } else out.set('...', null);
    return out;
  }

  /** Keys of every .set()/.values() chained onto a Kysely write call. */
  private chainKeys(call: ts.CallExpression): Map<string, ts.Expression | null> {
    const out = new Map<string, ts.Expression | null>();
    let current: ts.Node = call;
    for (;;) {
      const access = this.parents.get(current);
      if (!access || !ts.isPropertyAccessExpression(access) || access.expression !== current) return out;
      const outer = this.parents.get(access);
      if (!outer || !ts.isCallExpression(outer) || outer.expression !== access) return out;
      const method = access.name.text;
      if (method === 'set' || method === 'values') {
        const [first, second] = outer.arguments;
        if (first && second && ts.isStringLiteral(first)) out.set(first.text, second);
        else if (first) this.keys(first).forEach((v, k) => out.set(k, v));
      }
      current = outer;
    }
  }

  private add(op: WriteOp, table: string, keys: WriteKeys): void {
    const signature = this.classify(op, table, keys);
    if (signature) this.sites.push(signature);
  }

  private rawSql(node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression): void {
    const placeholders: ts.Expression[] = [];
    let text: string;
    if (ts.isTemplateExpression(node)) {
      text = node.head.text;
      for (const span of node.templateSpans) {
        text += `\uE000${placeholders.length}\uE001${span.literal.text}`;
        placeholders.push(span.expression);
      }
    } else text = node.text;

    const pattern = /\b(insert\s+into|delete\s+from|update)\s+(?:public\.)?("?[A-Za-z_]\w*"?|\uE000\d+\uE001)([^;]*)/gi;
    for (const match of text.matchAll(pattern)) {
      const op = /^insert/i.test(match[1]) ? 'insert' : /^delete/i.test(match[1]) ? 'delete' : 'update';
      const slot = /\uE000(\d+)\uE001/.exec(match[2]);
      const tables = slot ? this.tables(placeholders[Number(slot[1])]) : new Set([literalTable(match[2])]);
      const rest = match[3] || '';
      const keys = new Map<string, ts.Expression | null>();
      if (op === 'update') {
        const setClause =
          /^(?:\s+(?:as\s+)?(?!set\b)[A-Za-z_]\w*)?\s*\bset\b([\s\S]*?)(?:\bwhere\b|\breturning\b|$)/i.exec(rest);
        // "update" followed by no SET clause is prose or ON CONFLICT ... DO UPDATE.
        if (!setClause) continue;
        for (const column of setClause[1].matchAll(/(?:^|,)\s*"?([A-Za-z_]\w*)"?\s*=/g)) keys.set(column[1], null);
      } else if (op === 'insert') {
        const columns = /^\s*\(([^)]*)\)/.exec(rest);
        if (!columns) keys.set('...', null);
        else for (const column of columns[1].split(',')) keys.set(column.replace(/["\s]/g, ''), null);
      }
      for (const table of tables) this.add(op, table, keys);
    }
  }

  scan(): string[] {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const op = Object.prototype.hasOwnProperty.call(OPS, node.expression.name.text)
          ? OPS[node.expression.name.text]
          : undefined;
        if (op && node.arguments[0]) {
          const keys = this.chainKeys(node);
          for (const table of this.tables(node.arguments[0])) this.add(op, table, keys);
        }
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
        this.rawSql(node);
      }
      node.forEachChild(visit);
    };
    visit(this.sourceFile);
    return this.sites.sort();
  }
}

export function parseSource(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
}

export function scanWrites(source: string, classify: Classify = financialWrites): string[] {
  return new Scanner(parseSource('probe.ts', source), classify).scan();
}

export function listSourceFiles(dir: string = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== path.join(SRC_ROOT, 'database', 'migrations')) out.push(...listSourceFiles(full));
    } else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

export function repoPath(file: string): string {
  return path.relative(REPO_ROOT, file).split(path.sep).join('/');
}

/** repo-relative file -> sorted write signatures, for every file that writes. */
export function scanSourceTree(classify: Classify = financialWrites): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const file of listSourceFiles()) {
    const sites = new Scanner(parseSource(file, fs.readFileSync(file, 'utf8')), classify).scan();
    if (sites.length) out.set(repoPath(file), sites);
  }
  return out;
}
