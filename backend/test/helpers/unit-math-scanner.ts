/**
 * Finds "quantity x unit multiplier" written by hand.
 *
 * TypeScript: a `*` / `*=` whose one operand IS a unit multiplier
 * (identifier or property, possibly wrapped in Number(), Math.max(),
 * `|| 1`, `?? 1`) and whose other operand is not money (price, cost,
 * tier, offer, total ...). SQL: the same product inside a string or
 * template literal that names a quantity.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

export type UnitMathSite = { file: string; line: number; text: string };

const MULTIPLIER_NAME = /multiplier|^mult$/i;
/** Multipliers that are not unit conversion factors. */
const NOT_A_UNIT_MULTIPLIER = /^(overtime|fx|minor|variable|perpetual|geo|count|lateness|absence)\w*multiplier$/i;
const MONEY =
  /price|cost|discount|tier|offer|total(?!\w*(qty|quantity|pieces))|value|amount|rate|net(?!\w*(qty|quantity))|discountedBase|^(base|piece)$/i;

const SQL_FACTOR = /(?:coalesce\(\s*|nullif\(\s*|greatest\(\s*)*[\w.]*unit_?multiplier/i.source;
const SQL_QTY = /[\w.]*(?:qty|quantity)\}?\)?/i.source;
const SQL_PRODUCT = new RegExp(
  `${SQL_QTY}\\s*\\*\\s*${SQL_FACTOR}|${SQL_FACTOR}[\\w.,\\s]*\\)*\\s*\\*\\s*${SQL_QTY}`,
  'gi',
);

function isMultiplierOperand(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) {
    return isMultiplierOperand(node.expression);
  }
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
    const name = ts.isIdentifier(node) ? node.text : node.name.text;
    return MULTIPLIER_NAME.test(name) && !NOT_A_UNIT_MULTIPLIER.test(name);
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText();
    return /^(Number|Math\.(max|trunc|abs))$/.test(callee) && node.arguments.some(isMultiplierOperand);
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return isMultiplierOperand(node.left) || isMultiplierOperand(node.right);
    }
  }
  if (ts.isConditionalExpression(node)) {
    return isMultiplierOperand(node.whenTrue) || isMultiplierOperand(node.whenFalse);
  }
  return false;
}

export function scanUnitMathSource(file: string, source: string): UnitMathSite[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const sites: UnitMathSite[] = [];
  const add = (position: number, text: string): void => {
    const line = tree.getLineAndCharacterOfPosition(position).line + 1;
    sites.push({ file, line, text: text.replace(/\s+/g, ' ') });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.AsteriskToken || op === ts.SyntaxKind.AsteriskEqualsToken) {
        const left = isMultiplierOperand(node.left);
        const right = isMultiplierOperand(node.right);
        const other = left ? node.right : node.left;
        if ((left || right) && !MONEY.test(other.getText())) add(node.getStart(), node.getText());
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = node.getText();
      for (const match of text.matchAll(SQL_PRODUCT)) add(node.getStart() + (match.index ?? 0), match[0]);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return sites;
}

export function scanUnitMathTree(root: string, relativeTo: string): UnitMathSite[] {
  const sites: UnitMathSite[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name) && !/\.(spec|test)\.tsx?$|\.d\.ts$/.test(entry.name)) {
        const file = path.relative(relativeTo, full).replace(/\\/g, '/');
        sites.push(...scanUnitMathSource(file, fs.readFileSync(full, 'utf8')));
      }
    }
  };
  walk(root);
  return sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
