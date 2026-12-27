/**
 * Activity boundary of the POS / sales core. A change for one activity
 * (restaurant, retail, wholesale, pharmacy, offline desktop) has to stay
 * in its own scope. This is a source scan (comments and spec files
 * ignored) that pins today's state as a ratchet: a new file, or a higher
 * count in a listed file, fails. When a count goes DOWN, lower it here.
 * See POS_CAPABILITIES.md.
 */
import { strict as assert } from 'node:assert';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as ts from 'typescript';

const ROOT = resolve(__dirname, '../../..');
const BACKEND_MODULES = 'backend/src/modules';
const POS = 'frontend/src/features/pos';

const BACKEND_ACTIVITY = /\bactivityType\b|\bactivity_type\b|hasFeatureForAuth\(\s*auth\s*,\s*['"]restaurant['"]\s*\)/g;
const FRONTEND_ACTIVITY = /\bactivityType\b|\bis(?:Restaurant|Pharmacy|Wholesale)\w*|\bhasFeature\(/g;
const RUNTIME_MODE = /\bAPP_MODE\b|\bIS_ELECTRON\b|\bSELF_CONTAINED\b/;

const BACKEND_BASELINE: Record<string, number> = {
  'returns/helpers/cooked-recipe-return.helper.ts': 4,
  'sales/services/create-sale/insert-sale-and-stock.ts': 2,
  'sales/services/create-sale/load-sale-context.ts': 2,
  'sales/services/sales-edit-and-cancel/update-sale.service.ts': 5,
  'sales/services/sales-restaurant-and-serials.service.ts': 1,
};
const FRONTEND_BASELINE: Record<string, number> = {
  'components/PosWorkspace.tsx': 13,
  'components/pos-cart-panel/PosCartItemRow.tsx': 8,
  'components/pos-cart-panel/PosCartItemsList.tsx': 7,
  'components/pos-cart-panel/PosItemNotesDialog.tsx': 15,
  'components/pos-workspace/PosCheckoutDialog.tsx': 2,
  'components/pos-workspace/PosCheckoutDialogSections.tsx': 3,
  'components/pos-workspace/PosCheckoutFulfillmentSections.tsx': 4,
  'components/pos-workspace/PosDisplaysModal.tsx': 8,
  'components/pos-workspace/PosHeldDraftsDialog.tsx': 5,
  'components/pos-workspace/PosRestaurantOperationsModal.tsx': 3,
  'components/pos-workspace/PosShortcutsHelpModal.tsx': 3,
  'components/pos-workspace/PosWorkspaceHeader.tsx': 14,
  'components/pos-workspace/PosWorkspaceHeaderModals.tsx': 6,
  'components/pos-workspace/pos-checkout-payment/PosCheckoutApprovalChargesTip.tsx': 4,
  'components/pos-workspace/pos-workspace-header/PosWorkspaceHeaderCoreActions.tsx': 4,
  'components/pos-workspace/pos-workspace-header/PosWorkspaceHeaderHubButtons.tsx': 3,
  'components/pos-workspace/pos-workspace-header/PosWorkspaceHeaderTableControls.tsx': 4,
  'components/pos-workspace/pos-workspace/PosWorkspaceCheckoutDialogs.tsx': 3,
  'components/pos-workspace/pos-workspace/PosWorkspaceHeldDraftsDialog.tsx': 4,
  'components/pos-workspace/pos-workspace/PosWorkspaceTablesDialog.tsx': 3,
  'hooks/pos-workspace-actions/createPosWorkspaceAsyncActions.ts': 5,
  'hooks/usePosWorkspace.ts': 2,
  'lib/pos-availability.ts': 5,
  'pages/DisplaysPortalPage.tsx': 7,
  'pages/PosPage.tsx': 6,
};

function listSources(dir: string): string[] {
  const absolute = join(ROOT, dir);
  assert.ok(existsSync(absolute), `guarded folder is missing: ${dir}`);
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return listSources(path);
    return /\.tsx?$/.test(entry.name) && !/\.(spec|test|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

function parse(path: string): ts.SourceFile {
  const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, readFileSync(join(ROOT, path), 'utf8'), ts.ScriptTarget.Latest, true, kind);
}

const printer = ts.createPrinter({ removeComments: true });
const codeCache = new Map<string, string>();
function code(path: string): string {
  let text = codeCache.get(path);
  if (text === undefined) {
    text = printer.printFile(parse(path));
    codeCache.set(path, text);
  }
  return text;
}

const failures: string[] = [];

function ratchet(files: string[], base: string, pattern: RegExp, baseline: Record<string, number>, advice: string) {
  for (const file of files) {
    const name = relative(join(ROOT, base), join(ROOT, file)).replace(/\\/g, '/');
    const found = code(file).match(pattern)?.length ?? 0;
    const allowed = baseline[name] ?? 0;
    if (found > allowed) failures.push(`${file}: ${found} activity reads, ${allowed} allowed. ${advice}`);
  }
}

const backendFiles = ['sales', 'returns', 'cash-drawer'].flatMap((name) => listSources(`${BACKEND_MODULES}/${name}`));
const posFiles = listSources(POS);

ratchet(
  backendFiles,
  BACKEND_MODULES,
  BACKEND_ACTIVITY,
  BACKEND_BASELINE,
  'منطق النشاط لا يدخل محركات التسعير والإجماليات: ضعه في خدمة أو helper خاص بالنشاط واستدعه من مرحلة قائمة (POS_CAPABILITIES.md).',
);
ratchet(
  posFiles,
  POS,
  FRONTEND_ACTIVITY,
  FRONTEND_BASELINE,
  'قراءة النشاط مكانها مكوّن أو hook خاص بالنشاط، لا ملفات مشتركة جديدة (POS_CAPABILITIES.md).',
);

// The shared pricing files: no activity reads at all, and pure on the screen side.
const posPricing = [
  ...listSources(`${POS}/lib/pos-domain`),
  `${POS}/lib/pos-cart-totals.ts`,
  `${POS}/lib/pos-modifier-totals.ts`,
];
const serverPricing = [
  ...listSources(`${BACKEND_MODULES}/sales/engines`),
  `${BACKEND_MODULES}/sales/helpers/sales-write.helper.ts`,
];
for (const file of [...posPricing, ...serverPricing]) {
  const pattern = file.startsWith(POS) ? FRONTEND_ACTIVITY : BACKEND_ACTIVITY;
  if (code(file).match(pattern)) {
    failures.push(`${file}: pricing code must not know the activity. مرّر القيمة المحسوبة كمدخل من المستدعي.`);
  }
}

const IMPURE_IMPORT =
  /^react($|-|\/)|\/stores?(\/|$|-)|\/api(\/|$|-)|[.-]api$|\/hooks?(\/|$)|\/use[A-Z-]|\/components?(\/|$)/;
for (const file of posPricing) {
  const imports = ts.preProcessFile(readFileSync(join(ROOT, file), 'utf8'), true, true).importedFiles;
  for (const { fileName } of imports) {
    if (IMPURE_IMPORT.test(fileName)) {
      failures.push(`${file}: imports ${fileName}. ملفات التسعير دوال نقية؛ React والـstore والـAPI في المستدعي.`);
    }
  }
}

// A sale posts the same way in cloud and desktop.
for (const folder of ['create-sale', 'sales-edit-and-cancel']) {
  for (const file of listSources(`${BACKEND_MODULES}/sales/services/${folder}`)) {
    if (RUNTIME_MODE.test(code(file))) {
      failures.push(`${file}: reads the runtime mode. البيع يُرحَّل بنفس الطريقة في السحابة والديسكتوب.`);
    }
  }
}

// The desktop build has a local server, so it never queues offline sales.
const OFFLINE_SYNC = `${POS}/lib/pos-offline-sync.ts`;
let desktopRefusal = false;
ts.forEachChild(parse(OFFLINE_SYNC), (node) => {
  if (!ts.isFunctionDeclaration(node) || node.name?.text !== 'buildOfflineSale') return;
  const first = node.body?.statements[0];
  desktopRefusal = Boolean(
    first &&
    ts.isIfStatement(first) &&
    first.expression.getText() === 'isElectronOrSelfContainedDesktop()' &&
    ts.isBlock(first.thenStatement) &&
    first.thenStatement.statements.some((statement) => ts.isThrowStatement(statement)),
  );
});
if (!desktopRefusal) {
  failures.push(
    `${OFFLINE_SYNC}: buildOfflineSale must start by refusing the desktop build. طابور الأوفلاين للسحابة فقط.`,
  );
}

// No tenant-specific behaviour: column-to-column joins use onRef and are not matched.
const HARDCODED_TENANT = [
  /(?<!typeof [\w.?]{0,60})\btenant(?:_id|Id)\b\)?\s*(?:===|!==|==|!=)\s*['"`][^'"`]/,
  /['"`][^'"`\n]+['"`]\s*(?:===|!==|==|!=)\s*(?:String\()?[\w.?]*\btenant(?:_id|Id)\b/,
  /\bwhere\(\s*['"][\w.]*tenant_id['"]\s*,\s*['"](?:=|!=|<>)['"]\s*,\s*['"`]/,
  /\btenant_id\s*(?:=|!=|<>)\s*'[^'$\n]+'/,
];
for (const file of [...backendFiles, ...posFiles]) {
  if (HARDCODED_TENANT.some((pattern) => pattern.test(code(file)))) {
    failures.push(`${file}: compares a tenant id to a literal. اجعله إعداداً للمنشأة قيمته الافتراضية مغلقة.`);
  }
}

assert.equal(failures.length, 0, `POS activity boundary:\n${failures.join('\n')}`);
console.log('pos-activity-boundary.spec.ts passed');
