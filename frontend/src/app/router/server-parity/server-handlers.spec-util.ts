import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

/*
 * Reads the backend controllers as source and returns the gate each HTTP
 * handler declares, the way PermissionsGuard resolves it: handler metadata
 * overrides class metadata, key by key.
 */
export interface ServerHandler {
  feature: string | null;
  extraFeature: string | null;
  required: string[];
  requiredAny: string[];
}

const BACKEND_SRC = resolve(__dirname, "../../../../../backend/src");

function controllerFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return controllerFiles(full);
    return entry.name.endsWith(".controller.ts") ? [full] : [];
  });
}

function decorators(node: ts.HasDecorators): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const decorator of ts.getDecorators(node) ?? []) {
    const call = decorator.expression;
    if (!ts.isCallExpression(call)) continue;
    found.set(
      call.expression.getText(),
      call.arguments.map((arg) =>
        ts.isStringLiteral(arg) ? arg.text : arg.getText(),
      ),
    );
  }
  return found;
}

export function readServerHandlers(): Map<string, ServerHandler> {
  const handlers = new Map<string, ServerHandler>();
  for (const file of controllerFiles(BACKEND_SRC)) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    source.forEachChild((node) => {
      if (!ts.isClassDeclaration(node) || !node.name) return;
      const onClass = decorators(node);
      // AccountingAccessGuard narrows its controllers to the 'accounting' key
      // (admins included by role), whatever the permission decorators list.
      const accountingOnly = (onClass.get("UseGuards") ?? []).includes(
        "AccountingAccessGuard",
      );
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const onHandler = decorators(member);
        if (
          !["Get", "Post", "Put", "Patch", "Delete"].some((verb) =>
            onHandler.has(verb),
          )
        )
          continue;
        const read = (key: string) => onHandler.get(key) ?? onClass.get(key);
        handlers.set(`${node.name!.text}.${member.name.getText()}`, {
          feature: read("RequireFeature")?.[0] ?? null,
          extraFeature: read("RequireAdditionalFeature")?.[0] ?? null,
          required: accountingOnly
            ? ["accounting"]
            : (read("RequirePermissions") ?? []),
          requiredAny: accountingOnly
            ? []
            : (read("RequireAnyPermission") ?? []),
        });
      }
    });
  }
  return handlers;
}
