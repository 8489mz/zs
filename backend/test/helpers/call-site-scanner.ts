/*
 * Small AST index of call sites, grouped by the nearest named function
 * that contains them. Used by the treasury/journal pairing guard.
 */
import * as fs from 'node:fs';
import * as ts from 'typescript';
import { listSourceFiles, parseSource, repoPath } from './financial-write-scanner';

export interface CallSite {
  file: string;
  /** Nearest enclosing method, function or named function value. */
  method: string;
  callee: string;
  node: ts.CallExpression;
}

function functionName(node: ts.Node): string | undefined {
  if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) {
    return ts.isIdentifier(node.name) ? node.name.text : undefined;
  }
  if (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) {
    const init = node.initializer;
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isIdentifier(node.name)) {
      return node.name.text;
    }
  }
  return undefined;
}

function calleeName(expression: ts.Expression): string {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return '';
}

export function indexCalls(): CallSite[] {
  const out: CallSite[] = [];
  for (const file of listSourceFiles()) {
    const relative = repoPath(file);
    const visit = (node: ts.Node, method: string): void => {
      const owner = functionName(node) ?? method;
      if (ts.isCallExpression(node)) {
        out.push({ file: relative, method: owner, callee: calleeName(node.expression), node });
      }
      node.forEachChild((child) => visit(child, owner));
    };
    visit(parseSource(file, fs.readFileSync(file, 'utf8')), '<module>');
  }
  return out;
}
