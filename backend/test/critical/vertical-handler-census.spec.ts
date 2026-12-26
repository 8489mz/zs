import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { VERTICAL_HANDLER_CENSUS, type VerticalHandlerGate } from './helpers/vertical-handler-census';

/*
 * Handlers that live in a shared controller but whose name or path speaks of one vertical.
 * Each is listed with the gate that keeps it to that vertical, and the gate is verified on
 * the source. A new matching handler fails until it is listed with its gate.
 */

const MODULES = path.resolve(__dirname, '../../src/modules');
const SHARED_MODULES = ['sales', 'catalog', 'addons', 'inventory', 'partners', 'settings', 'storefront', 'reports'];
const VERTICAL_WORDS =
  /restaurant|kitchen|table|modifier|menu|food|waiter|kiosk|pharmacy|drug|prescription|maintenance|imei|serial|fashion|clothing|wholesale|\bvan\b|van-|aggregator/i;

interface Handler {
  classFeature: string | null;
  handlerFeature: string | null;
}

function controllerFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return controllerFiles(full);
    return entry.name.endsWith('.controller.ts') ? [full] : [];
  });
}

function decorators(node: ts.HasDecorators): Map<string, string> {
  const found = new Map<string, string>();
  for (const decorator of ts.getDecorators(node) ?? []) {
    const call = decorator.expression;
    if (ts.isCallExpression(call)) {
      found.set(call.expression.getText(), call.arguments.map((arg) => arg.getText()).join(' '));
    }
  }
  return found;
}

const code = (value: string | undefined) => value?.replace(/['"]/g, '') ?? null;

/** Controllers gated as a whole on a vertical are covered by the activity matrix. */
const VERTICAL_CLASS_FEATURES = new Set(['restaurant', 'pharmacy', 'maintenance', 'import', 'manufacturing']);

function scan(): Map<string, Handler> {
  const matches = new Map<string, Handler>();
  for (const moduleName of SHARED_MODULES) {
    for (const file of controllerFiles(path.join(MODULES, moduleName))) {
      const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      source.forEachChild((node) => {
        if (!ts.isClassDeclaration(node) || !node.name) return;
        const onClass = decorators(node);
        const classFeature = code(onClass.get('RequireFeature'));
        if (classFeature && VERTICAL_CLASS_FEATURES.has(classFeature)) return;
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member)) continue;
          const onHandler = decorators(member);
          const verb = ['Get', 'Post', 'Put', 'Patch', 'Delete'].find((name) => onHandler.has(name));
          if (!verb) continue;
          const handlerName = member.name.getText();
          if (!VERTICAL_WORDS.test(`${handlerName} ${onHandler.get(verb)}`)) continue;
          matches.set(`${node.name!.text}.${handlerName}`, {
            classFeature,
            handlerFeature: code(onHandler.get('RequireFeature') ?? onHandler.get('RequireAdditionalFeature')),
          });
        }
      });
    }
  }
  return matches;
}

function actualGate(handler: Handler, vertical: string): VerticalHandlerGate['gate'] {
  if (handler.handlerFeature === vertical) return 'handler';
  return handler.classFeature === vertical ? 'class' : 'none';
}

function main(): void {
  const found = scan();
  assert.deepEqual(
    [...found.keys()].sort(),
    Object.keys(VERTICAL_HANDLER_CENSUS).sort(),
    'a handler naming one vertical must be listed in the census with its gate (and stale rows removed)',
  );
  for (const [name, entry] of Object.entries(VERTICAL_HANDLER_CENSUS)) {
    assert.ok(entry.reason, `${name} needs a reason`);
    const handler = found.get(name)!;
    if (entry.gate === 'class' || entry.gate === 'handler') {
      assert.equal(actualGate(handler, entry.vertical), entry.gate, `${name} is not gated as listed`);
      continue;
    }
    assert.equal(handler.handlerFeature, null, `${name} carries a handler gate: list it as 'handler'`);
    if (entry.gate === 'service') {
      assert.ok(entry.check, `${name} must say where its service check lives`);
      const [file, needle] = entry.check;
      assert.ok(
        fs.readFileSync(path.join(MODULES, file), 'utf8').includes(needle),
        `${name}: ${needle} not found in ${file}`,
      );
    }
  }
  console.log(`vertical-handler-census: PASS (${found.size} handlers)`);
}

main();
