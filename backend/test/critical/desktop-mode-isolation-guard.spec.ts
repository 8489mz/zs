/*
 * Desktop / cloud isolation: the runtime mode is decided only by
 * src/config/app-mode.ts (isDesktopRuntimeMode) and
 * src/config/scheduler-eligibility.ts. Passing APP_MODE straight into
 * those helpers is fine; every other read of APP_MODE / IS_ELECTRON /
 * PORTABLE_MODE is pinned below with its reason. A new direct read
 * turns this spec red: use isDesktopRuntimeMode instead.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { MODE_READ_ALLOWLIST } from '../fixtures/mode-read-allowlist';

const SRC = path.resolve(__dirname, '../../src');
const MODE_NAMES = new Set(['APP_MODE', 'IS_ELECTRON', 'PORTABLE_MODE']);
const DECIDERS = new Set(['config/app-mode.ts', 'config/scheduler-eligibility.ts']);
const SINKS = new Set(['isDesktopRuntimeMode', 'normalizeAppMode']);

function walkFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'migrations' ? [] : walkFiles(full);
    return /\.ts$/.test(entry.name) && !/\.(d|spec)\.ts$/.test(entry.name) ? [full] : [];
  });
}

function modeNameOf(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node) && MODE_NAMES.has(node.name.text)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return MODE_NAMES.has(node.argumentExpression.text) ? node.argumentExpression.text : null;
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const arg = node.arguments[0];
    if (/^get(OrThrow)?$/.test(node.expression.name.text) && arg && ts.isStringLiteralLike(arg)) {
      if (arg.text === 'app.mode') return 'APP_MODE';
      return MODE_NAMES.has(arg.text) ? arg.text : null;
    }
  }
  return null;
}

/** True when the value only feeds one of the canonical helpers (through ||, ??, parentheses). */
function feedsSink(node: ts.Node): boolean {
  let current = node;
  while (current.parent) {
    const parent: ts.Node = current.parent;
    if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)) {
      return SINKS.has(parent.expression.text) && parent.arguments.includes(current as ts.Expression);
    }
    const passThrough =
      ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      (ts.isBinaryExpression(parent) &&
        [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind));
    if (!passThrough) return false;
    current = parent;
  }
  return false;
}

export function countDirectReads(source: string, fileName = 'x.ts'): number {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    const name = modeNameOf(node);
    if (name && !(name === 'APP_MODE' && feedsSink(node))) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}

// The detector itself.
assert.equal(countDirectReads("if (process.env.IS_ELECTRON === 'true') {}"), 1);
assert.equal(countDirectReads("const m = process.env['APP_MODE'];"), 1);
assert.equal(countDirectReads("const m = config.get<string>('APP_MODE') === 'CLOUD_SAAS';"), 1);
assert.equal(countDirectReads('isDesktopRuntimeMode(process.env.APP_MODE);'), 0);
assert.equal(countDirectReads("isDesktopRuntimeMode(c.get('APP_MODE') || process.env.APP_MODE);"), 0);
assert.equal(countDirectReads('isDesktopRuntimeMode(process.env.PORTABLE_MODE);'), 1);

const actual: Record<string, number> = {};
for (const full of walkFiles(SRC)) {
  const rel = path.relative(SRC, full).replace(/\\/g, '/');
  if (DECIDERS.has(rel)) continue;
  const count = countDirectReads(fs.readFileSync(full, 'utf8'), rel);
  if (count) actual[rel] = count;
}

const problems: string[] = [];
for (const [file, count] of Object.entries(actual)) {
  const pinned = MODE_READ_ALLOWLIST[file]?.reads ?? 0;
  if (count > pinned) {
    problems.push(`${file}: ${count} direct mode reads (pinned ${pinned}) — use isDesktopRuntimeMode()`);
  }
}
for (const [file, entry] of Object.entries(MODE_READ_ALLOWLIST)) {
  assert.ok(entry.reason.trim().length > 10, `${file}: allowlist entry needs a reason`);
  if ((actual[file] ?? 0) < entry.reads) {
    problems.push(`${file}: pinned ${entry.reads} but found ${actual[file] ?? 0} — lower the pin`);
  }
}
assert.deepEqual(problems, []);
console.log(`desktop-mode-isolation-guard.spec: ok (${Object.keys(actual).length} pinned files)`);
