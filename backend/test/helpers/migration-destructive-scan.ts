import * as ts from 'typescript';

const SQL_RULES: [RegExp, string][] = [
  [/\bDROP\s+(TABLE|COLUMN|SCHEMA)\b/i, 'DROP TABLE/COLUMN'],
  [/\bTRUNCATE\b/i, 'TRUNCATE'],
  [/\bDELETE\s+FROM\b(?![\s\S]*\bWHERE\b)/i, 'DELETE without WHERE'],
];

function isDown(node: ts.Node): boolean {
  const named =
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isVariableDeclaration(node);
  return named && !!node.name && ts.isIdentifier(node.name) && node.name.text === 'down';
}

/** The whole call chain a method call belongs to, e.g. db.deleteFrom(x).where(y).execute(). */
function chainText(node: ts.Node): string {
  let top = node;
  while (ts.isPropertyAccessExpression(top.parent) || ts.isCallExpression(top.parent)) top = top.parent;
  return top.getText();
}

/** Data-destroying statements a migration runs on the way up (down() and comments are ignored). */
export function findDestructiveStatements(source: string): string[] {
  const file = ts.createSourceFile('migration.ts', source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const checkSql = (text: string): void => {
    for (const statement of text.split(';')) {
      for (const [rule, label] of SQL_RULES) if (rule.test(statement)) hits.push(label);
    }
  };
  const visit = (node: ts.Node): void => {
    if (isDown(node)) return;
    if (ts.isStringLiteralLike(node)) checkSql(node.text);
    else if (ts.isTemplateExpression(node)) checkSql(node.getText());
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (method === 'dropTable' || method === 'dropColumn') hits.push(method);
      if (method === 'deleteFrom' && !/\.where(Ref)?\(/.test(chainText(node))) hits.push('deleteFrom without where');
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}
