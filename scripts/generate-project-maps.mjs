#!/usr/bin/env node
/**
 * Deterministic hierarchical Project Maps generator & verifier.
 *
 * Outputs:
 *   - docs/maps/README.md               (Layer 0 compact index)
 *   - docs/maps/backend/<module>.md     (Layer 1 compact card per backend module)
 *   - docs/maps/frontend/<feature>.md   (Layer 1 compact card per frontend feature)
 *
 * Determinism guarantees (clean Git diffs, Windows/Linux CI parity):
 *   - Zero timestamps, commit SHAs, or line numbers.
 *   - Pure ASCII sorting (never locale-dependent localeCompare).
 *   - Normalized LF newlines; --check compares LF-normalized content and flags orphans.
 *
 * Usage:
 *   node scripts/generate-project-maps.mjs --write
 *   node scripts/generate-project-maps.mjs --check
 *   node scripts/generate-project-maps.mjs --json
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments, TARGET_TABLES as FINANCIAL_TABLES } from './generate-db-table-impact.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const MAPS_DIR = path.join(REPO_ROOT, 'docs', 'maps');
const BACKEND_MODULES_DIR = path.join(REPO_ROOT, 'backend', 'src', 'modules');
const FRONTEND_FEATURES_DIR = path.join(REPO_ROOT, 'frontend', 'src', 'features');
const BACKEND_TESTS_DIR = path.join(REPO_ROOT, 'backend', 'test', 'critical');
const DB_TYPES_PATH = path.join(REPO_ROOT, 'backend', 'src', 'database', 'database.types.ts');

const FINANCIAL_SET = new Set(FINANCIAL_TABLES);
const QUARANTINED_TIER2 = new Set(['hr', 'maritime-freight', 'contracting']);
const CORE_MODULES = new Set([
  'accounting',
  'activation',
  'catalog',
  'inventory',
  'partners',
  'saas-admin',
  'sessions',
  'settings',
  'tenant-subscription',
  'users',
]);
const SECONDARY_MODULES = new Set(['addons', 'ai-copilot', 'bosta', 'crm', 'gcc-shipping', 'public', 'reports']);

// Counterpart mapping aligned with docs/reviews/MODULE_ENTRYPOINTS.md
const BE_TO_FE = {
  accounting: ['accounting'],
  activation: ['activation'],
  addons: ['pos', 'products'],
  'ai-copilot': ['ai-copilot'],
  approvals: ['approvals'],
  bosta: ['storefront'],
  'cash-drawer': ['cash-drawer'],
  catalog: ['products'],
  contracting: ['contracting'],
  crm: ['crm'],
  'delivery-reps': ['delivery-reps'],
  'gcc-shipping': ['storefront'],
  hr: ['hr'],
  'import-sales': ['import-sales'],
  inventory: ['inventory', 'products'],
  maintenance: ['maintenance'],
  'manager-actions': ['approvals'],
  manufacturing: ['manufacturing'],
  'maritime-freight': ['maritime-freight'],
  partners: ['accounts', 'customers', 'suppliers'],
  pharmacy: ['pharmacy'],
  pricing: ['pricing-center'],
  public: ['public-trial'],
  purchases: ['purchases'],
  reports: ['reports', 'dashboard'],
  returns: ['returns'],
  'saas-admin': ['saas-admin'],
  sales: ['sales', 'pos'],
  services: ['services'],
  sessions: ['auth'],
  settings: ['settings', 'apps-store', 'updates'],
  storefront: ['storefront'],
  'tax-integration': ['tax-integration'],
  'tenant-subscription': ['saas-admin', 'settings'],
  tradein: ['tradein'],
  treasury: ['treasury'],
  users: ['auth'],
};

const FE_TO_BE = {};
for (const [be, fes] of Object.entries(BE_TO_FE)) {
  for (const fe of fes) {
    if (!FE_TO_BE[fe]) FE_TO_BE[fe] = [];
    FE_TO_BE[fe].push(be);
  }
}

function asciiCmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function asciiSort(arr) {
  return [...arr].sort(asciiCmp);
}

function listDirs(dir) {
  return asciiSort(
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name),
  );
}

function walkFiles(dir, exts, includeSpecs = false, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walkFiles(full, exts, includeSpecs, out);
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      const isSpec = /\.(spec|test)\.(ts|tsx)$/.test(entry.name);
      if (includeSpecs === isSpec) out.push(full);
    }
  }
  return out;
}

function extractImportSpecifiers(cleanSource) {
  const found = [];
  for (const re of [/from\s+['"]([^'"]+)['"]/g, /^\s*import\s+['"]([^'"]+)['"]/gm, /import\(\s*['"]([^'"]+)['"]\)/g]) {
    let m;
    while ((m = re.exec(cleanSource)) !== null) found.push(m[1]);
  }
  return found;
}

function resolveBackendTarget(spec, relPosix) {
  let t = null;
  if (spec.startsWith('.')) t = path.posix.normalize(path.posix.join(path.posix.dirname(relPosix), spec));
  else if (spec.startsWith('src/modules/')) t = path.posix.normalize('backend/' + spec);
  if (!t) return null;
  const m = t.match(/^backend\/src\/modules\/([^/]+)(?:\/|$)/);
  return m ? m[1] : null;
}

function resolveFrontendTarget(spec, relPosix) {
  let t = null;
  if (spec.startsWith('.')) t = path.posix.normalize(path.posix.join(path.posix.dirname(relPosix), spec));
  else if (spec.startsWith('@/features/')) t = path.posix.normalize('frontend/src/' + spec.slice(2));
  else if (spec.startsWith('src/features/')) t = path.posix.normalize('frontend/' + spec);
  if (!t) return null;
  const m = t.match(/^frontend\/src\/features\/([^/]+)(?:\/|$)/);
  return m ? m[1] : null;
}

function computeSccs(edges) {
  const adj = new Map();
  const nodes = new Set();
  for (const key of edges.keys()) {
    const [u, v] = key.split('->');
    nodes.add(u);
    nodes.add(v);
    if (!adj.has(u)) adj.set(u, []);
    adj.get(u).push(v);
  }
  for (const list of adj.values()) list.sort(asciiCmp);

  let idx = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const sccMemberSet = new Set();
  const sccs = [];

  const strongConnect = (v) => {
    indices.set(v, idx);
    lowlink.set(v, idx);
    idx += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length >= 2) {
        comp.sort(asciiCmp);
        sccs.push(comp);
        for (const m of comp) sccMemberSet.add(m);
      }
    }
  };

  for (const n of asciiSort([...nodes])) {
    if (!indices.has(n)) strongConnect(n);
  }
  return { sccs, sccMemberSet };
}

function loadKnownSchemaTables() {
  const tables = new Set(FINANCIAL_TABLES);
  if (!fs.existsSync(DB_TYPES_PATH)) return tables;
  const src = fs.readFileSync(DB_TYPES_PATH, 'utf8');
  const ifaceRe = /export\s+interface\s+Database\s*\{([\s\S]*?)\n\}/g;
  let m;
  while ((m = ifaceRe.exec(src)) !== null) {
    for (const line of m[1].split('\n')) {
      const col = line.match(/^\s+([a-z][a-z0-9_]*)\s*:/);
      if (col) tables.add(col[1]);
    }
  }
  return tables;
}

function extractModuleTables(cleanSource, knownTables) {
  const writes = new Set();
  const reads = new Set();
  const withoutDelete = cleanSource.replace(/\bDELETE\s+FROM\b/gi, 'DELETE_MASK');

  const addTable = (set, raw, requireKnown) => {
    const name = raw.split(/\s+/)[0].replace(/^public\./i, '').replace(/"/g, '').toLowerCase();
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) return;
    if (requireKnown && !knownTables.has(name)) return;
    set.add(name);
  };

  // Kysely explicit builder calls (trust table name directly even via anyDb)
  for (const re of [
    /\.insertInto\(\s*['"]([a-zA-Z0-9_]+)(?:\s+as\s+\w+)?['"]/g,
    /\.updateTable\(\s*['"]([a-zA-Z0-9_]+)(?:\s+as\s+\w+)?['"]/g,
    /\.deleteFrom\(\s*['"]([a-zA-Z0-9_]+)(?:\s+as\s+\w+)?['"]/g,
  ]) {
    let m;
    while ((m = re.exec(cleanSource)) !== null) addTable(writes, m[1], false);
  }

  for (const re of [
    /\.selectFrom\(\s*['"]([a-zA-Z0-9_]+)(?:\s+as\s+\w+)?['"]/g,
    /\.(?:inner|left|right|full)Join\(\s*['"]([a-zA-Z0-9_]+)(?:\s+as\s+\w+)?['"]/g,
  ]) {
    let m;
    while ((m = re.exec(cleanSource)) !== null) addTable(reads, m[1], false);
  }

  // Raw SQL (strictly filtered against known schema tables to eliminate false positives)
  for (const re of [
    /\bINSERT\s+INTO\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?(?![a-zA-Z0-9_])/gi,
    /\bUPDATE\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?(?![a-zA-Z0-9_])\s+(?:(?:AS\s+)?[a-zA-Z_]\w*\s+)?SET\b/gi,
    /\bDELETE\s+FROM\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?(?![a-zA-Z0-9_])/gi,
  ]) {
    let m;
    while ((m = re.exec(cleanSource)) !== null) addTable(writes, m[1], true);
  }

  const rawReadRe = /\b(?:FROM|JOIN)\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?(?![a-zA-Z0-9_])/gi;
  let m;
  while ((m = rawReadRe.exec(withoutDelete)) !== null) addTable(reads, m[1], true);

  return { writes, reads };
}

function parseDecoratorPaths(rawArg) {
  const strings = [...rawArg.matchAll(/['"]([^'"]*)['"]/g)].map((x) => x[1]);
  if (strings.length === 0) return [''];
  // Deduplicate v1/<x> alias when <x> is already present in the same decorator array.
  const set = new Set(strings);
  const filtered = strings.filter((s) => !(s.startsWith('v1/') && set.has(s.slice(3))));
  return filtered.length > 0 ? filtered : [strings[0]];
}

function extractControllerRoutes(cleanSource) {
  const ctrlMatch = cleanSource.match(/@Controller\(\s*([^)]*)\)/);
  const basePaths = ctrlMatch ? parseDecoratorPaths(ctrlMatch[1]) : [''];
  const base = basePaths[0] ? `/${basePaths[0].replace(/^\/+|\/+$/g, '')}` : '';
  const routes = [];
  const routeRe = /@(Get|Post|Put|Patch|Delete)\(\s*([^)]*)\)/g;
  let m;
  while ((m = routeRe.exec(cleanSource)) !== null) {
    const method = m[1].toUpperCase();
    const paths = parseDecoratorPaths(m[2]);
    for (const p of paths) {
      const sub = p.replace(/^\/+|\/+$/g, '');
      const full = sub ? `${base}/${sub}` : base || '/';
      routes.push(`${method} ${full.replace(/\/+/g, '/')}`);
    }
  }
  return { base: base || '/', routes: asciiSort([...new Set(routes)]) };
}

function extractExportedSymbols(cleanSource) {
  const syms = new Set();
  for (const re of [
    /\bexport\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_]+)/g,
    /\bexport\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g,
    /\bexport\s+const\s+([A-Za-z0-9_]+)/g,
  ]) {
    let m;
    while ((m = re.exec(cleanSource)) !== null) syms.add(m[1]);
  }
  return asciiSort([...syms]);
}

function extractIndexExports(cleanSource) {
  const items = new Set();
  const namedRe = /export\s+(?:type\s+)?\{([^}]+)\}/g;
  let m;
  while ((m = namedRe.exec(cleanSource)) !== null) {
    for (const part of m[1].split(',')) {
      const token = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
      const name = (token[1] || token[0] || '').trim();
      if (name) items.add(name);
    }
  }
  const starRe = /export\s+\*\s+from\s+['"]([^'"]+)['"]/g;
  while ((m = starRe.exec(cleanSource)) !== null) {
    items.add(`* from ${m[1]}`);
  }
  for (const sym of extractExportedSymbols(cleanSource)) items.add(sym);
  return asciiSort([...items]);
}

function summarizeList(items, limit, wrapCode = true) {
  if (items.length === 0) return 'none';
  const shown = items.slice(0, limit).map((x) => (wrapCode ? `\`${x}\`` : x));
  const extra = items.length - shown.length;
  return extra > 0 ? `${shown.join(', ')} *(+${extra} more)*` : shown.join(', ');
}

function sortTablesFinFirst(tables) {
  const fin = asciiSort(tables.filter((t) => FINANCIAL_SET.has(t)));
  const rest = asciiSort(tables.filter((t) => !FINANCIAL_SET.has(t)));
  return [...fin, ...rest];
}

function indexBackendCriticalSpecs(backendModules) {
  const byMod = Object.fromEntries(backendModules.map((m) => [m, new Set()]));
  if (!fs.existsSync(BACKEND_TESTS_DIR)) return byMod;
  const specFiles = asciiSort(
    fs.readdirSync(BACKEND_TESTS_DIR).filter((f) => f.endsWith('.spec.ts')),
  );
  for (const file of specFiles) {
    const src = fs.readFileSync(path.join(BACKEND_TESTS_DIR, file), 'utf8');
    // Match real TypeScript imports from src/modules/<mod>/ (avoids repo-wide meta-guard string scans)
    const impRe = /from\s+['"][^'"]*src\/modules\/([a-z0-9-]+)\//g;
    let m;
    let matchedAny = false;
    while ((m = impRe.exec(src)) !== null) {
      if (byMod[m[1]]) {
        byMod[m[1]].add(file);
        matchedAny = true;
      }
    }
    for (const mod of backendModules) {
      const prefix =
        mod === 'delivery-reps'
          ? /^(delivery-reps?|van-|rep-|driver-)/
          : mod === 'sales'
            ? /^(sales?|pos-|restaurant-|cashier-)/
            : new RegExp(`^${mod}[-.]`);
      if (prefix.test(file)) {
        byMod[mod].add(file);
        matchedAny = true;
      }
    }
    void matchedAny;
  }
  return byMod;
}

function tierLabel(mod) {
  if (QUARANTINED_TIER2.has(mod)) return 'Tier-2 Quarantine';
  if (CORE_MODULES.has(mod)) return 'Core (Tier 1)';
  if (SECONDARY_MODULES.has(mod)) return 'Secondary';
  return 'Primary (Tier 1)';
}

export function buildAllProjectMaps(repoRoot = REPO_ROOT) {
  const knownTables = loadKnownSchemaTables();
  const beModules = listDirs(BACKEND_MODULES_DIR);
  const feFeatures = listDirs(FRONTEND_FEATURES_DIR);

  // 1. Scan Backend edges + module details
  const beEdges = new Map();
  const beData = {};
  const specsByMod = indexBackendCriticalSpecs(beModules);

  for (const mod of beModules) {
    const modDir = path.join(BACKEND_MODULES_DIR, mod);
    const files = asciiSort(walkFiles(modDir, ['.ts'], false));
    const controllers = [];
    const topServices = [];
    const engines = [];
    const subdirCounts = new Map();
    const writes = new Set();
    const reads = new Set();
    const controllerRoutes = [];
    let totalRoutes = 0;

    for (const full of files) {
      const relRepo = path.relative(repoRoot, full).split(path.sep).join('/');
      const relMod = path.relative(modDir, full).split(path.sep).join('/');
      const clean = stripComments(fs.readFileSync(full, 'utf8'));

      // Subdirectory census
      const slash = relMod.indexOf('/');
      if (slash > 0) {
        const sub = relMod.slice(0, slash);
        subdirCounts.set(sub, (subdirCounts.get(sub) || 0) + 1);
      }

      if (relMod.endsWith('.controller.ts')) {
        controllers.push(relMod);
        const r = extractControllerRoutes(clean);
        totalRoutes += r.routes.length;
        controllerRoutes.push({ file: path.posix.basename(relMod), base: r.base, routes: r.routes });
      } else if (relMod.endsWith('.engine.ts')) {
        engines.push(relMod);
      } else if (relMod.endsWith('.service.ts') && relMod.split('/').length <= 2) {
        topServices.push(relMod);
      }

      // Cross-module imports
      for (const spec of extractImportSpecifiers(clean)) {
        const target = resolveBackendTarget(spec, relRepo);
        if (target && target !== mod) {
          const key = `${mod}->${target}`;
          beEdges.set(key, (beEdges.get(key) || 0) + 1);
        }
      }

      // Kysely / SQL table footprint (skip demo-data wipe utilities so settings reflects real ops)
      if (!/demo-data|wipe-tables/i.test(relMod)) {
        const t = extractModuleTables(clean, knownTables);
        for (const w of t.writes) writes.add(w);
        for (const r of t.reads) reads.add(r);
      }
    }

    beData[mod] = {
      name: mod,
      tier: tierLabel(mod),
      fileCount: files.length,
      controllers: asciiSort(controllers),
      topServices: asciiSort(topServices),
      engines: asciiSort(engines),
      subdirs: asciiSort([...subdirCounts.keys()]).map((k) => `${k}/ (${subdirCounts.get(k)})`),
      controllerRoutes: controllerRoutes.sort((a, b) => asciiCmp(a.file, b.file)),
      totalRoutes,
      writes: sortTablesFinFirst([...writes]),
      reads: sortTablesFinFirst([...reads]),
      tests: asciiSort([...specsByMod[mod]]),
      feCounterparts: asciiSort(BE_TO_FE[mod] || []),
      outbound: [],
      inbound: [],
      inScc: false,
    };
  }

  const beScc = computeSccs(beEdges);
  for (const mod of beModules) {
    beData[mod].inScc = beScc.sccMemberSet.has(mod);
  }
  for (const [key, count] of beEdges.entries()) {
    const [u, v] = key.split('->');
    if (beData[u]) beData[u].outbound.push({ target: v, count });
    if (beData[v]) beData[v].inbound.push({ source: u, count });
  }
  for (const mod of beModules) {
    beData[mod].outbound.sort((a, b) => asciiCmp(a.target, b.target));
    beData[mod].inbound.sort((a, b) => asciiCmp(a.source, b.source));
  }

  // 2. Scan Frontend edges + feature details
  const feEdges = new Map();
  const feData = {};

  for (const feat of feFeatures) {
    const featDir = path.join(FRONTEND_FEATURES_DIR, feat);
    const files = asciiSort(walkFiles(featDir, ['.ts', '.tsx'], false));
    const specs = asciiSort(
      walkFiles(featDir, ['.ts', '.tsx'], true).map((f) => path.relative(featDir, f).split(path.sep).join('/')),
    );
    const pages = [];
    const apis = [];
    const hooks = [];
    const subdirCounts = new Map();
    let indexExports = [];

    for (const full of files) {
      const relRepo = path.relative(repoRoot, full).split(path.sep).join('/');
      const relFeat = path.relative(featDir, full).split(path.sep).join('/');
      const clean = stripComments(fs.readFileSync(full, 'utf8'));

      const slash = relFeat.indexOf('/');
      if (slash > 0) {
        const sub = relFeat.slice(0, slash);
        subdirCounts.set(sub, (subdirCounts.get(sub) || 0) + 1);
      }

      if (relFeat === 'index.ts' || relFeat === 'index.tsx') {
        indexExports = extractIndexExports(clean);
      } else if (/Page\.tsx$/.test(relFeat) || relFeat.startsWith('pages/')) {
        if (/\.tsx$/.test(relFeat)) pages.push(relFeat);
      } else if (relFeat.startsWith('api/') || /\.api\.ts$/.test(relFeat)) {
        apis.push(relFeat);
      } else if (relFeat.startsWith('hooks/') && relFeat.split('/').length <= 2) {
        hooks.push(relFeat);
      }

      for (const spec of extractImportSpecifiers(clean)) {
        const target = resolveFrontendTarget(spec, relRepo);
        if (target && target !== feat) {
          const key = `${feat}->${target}`;
          feEdges.set(key, (feEdges.get(key) || 0) + 1);
        }
      }
    }

    feData[feat] = {
      name: feat,
      fileCount: files.length,
      indexExports,
      pages: asciiSort([...new Set(pages)]),
      apis: asciiSort([...new Set(apis)]),
      hooks: asciiSort([...new Set(hooks)]),
      subdirs: asciiSort([...subdirCounts.keys()]).map((k) => `${k}/ (${subdirCounts.get(k)})`),
      tests: specs,
      beCounterparts: asciiSort(FE_TO_BE[feat] || []),
      outbound: [],
      inbound: [],
      inScc: false,
    };
  }

  const feScc = computeSccs(feEdges);
  for (const feat of feFeatures) {
    feData[feat].inScc = feScc.sccMemberSet.has(feat);
  }
  for (const [key, count] of feEdges.entries()) {
    const [u, v] = key.split('->');
    if (feData[u]) feData[u].outbound.push({ target: v, count });
    if (feData[v]) feData[v].inbound.push({ source: u, count });
  }
  for (const feat of feFeatures) {
    feData[feat].outbound.sort((a, b) => asciiCmp(a.target, b.target));
    feData[feat].inbound.sort((a, b) => asciiCmp(a.source, b.source));
  }

  return { beModules, feFeatures, beData, feData, beSccs: beScc.sccs, feSccs: feScc.sccs };
}

function formatTableTag(t) {
  return FINANCIAL_SET.has(t) ? `\`${t}\`[FIN]` : `\`${t}\``;
}

function renderBackendCard(m) {
  const lines = [];
  lines.push(`# Backend Map: \`${m.name}\``);
  lines.push('');
  lines.push('> Generated by `node scripts/generate-project-maps.mjs --write`. Do not hand-edit.');
  lines.push('');
  lines.push(
    `- **Path:** \`backend/src/modules/${m.name}/\` | **Tier:** ${m.tier} | **SCC:** ${m.inScc ? 'in BE SCC' : 'DAG-clean'}`,
  );
  lines.push(
    `- **Files:** ${m.fileCount} TS | **API Endpoints:** ${m.totalRoutes} | **FE Counterparts:** ${
      m.feCounterparts.length ? m.feCounterparts.map((f) => `[${f}](../frontend/${f}.md)`).join(', ') : 'none'
    }`,
  );
  lines.push('');
  lines.push('## Key Files');
  lines.push(`- **Module:** \`${m.name}.module.ts\``);
  lines.push(`- **Controllers (${m.controllers.length}):** ${summarizeList(m.controllers, 8)}`);
  lines.push(`- **Services (${m.topServices.length}):** ${summarizeList(m.topServices, 10)}`);
  lines.push(`- **Engines (${m.engines.length}):** ${summarizeList(m.engines, 10)}`);
  lines.push(`- **Subdirs:** ${summarizeList(m.subdirs, 12, false)}`);
  lines.push('');
  lines.push(`## API Routes (${m.totalRoutes})`);
  if (m.controllerRoutes.length === 0 || m.totalRoutes === 0) {
    lines.push('- _None._');
  } else {
    for (const cr of m.controllerRoutes) {
      if (cr.routes.length === 0) continue;
      const preview = cr.routes.slice(0, 10).map((r) => `\`${r}\``).join(', ');
      const extra = cr.routes.length > 10 ? ` *(+${cr.routes.length - 10} more)*` : '';
      lines.push(`- \`${cr.file}\` (${cr.routes.length}): ${preview}${extra}`);
    }
  }
  lines.push('');
  lines.push('## Kysely / SQL Table Footprint');
  lines.push(
    `- **Writes (${m.writes.length}):** ${
      m.writes.length ? m.writes.slice(0, 20).map(formatTableTag).join(', ') + (m.writes.length > 20 ? ` *(+${m.writes.length - 20} more)*` : '') : 'none'
    }`,
  );
  lines.push(
    `- **Reads (${m.reads.length}):** ${
      m.reads.length ? m.reads.slice(0, 24).map(formatTableTag).join(', ') + (m.reads.length > 24 ? ` *(+${m.reads.length - 24} more)*` : '') : 'none'
    }`,
  );
  lines.push('');
  lines.push('## Module Neighbors');
  lines.push(
    `- **Outbound (${m.outbound.length}):** ${
      m.outbound.length ? m.outbound.map((e) => `\`${e.target}\` (${e.count})`).join(', ') : 'none'
    }`,
  );
  lines.push(
    `- **Inbound (${m.inbound.length}):** ${
      m.inbound.length ? m.inbound.map((e) => `\`${e.source}\` (${e.count})`).join(', ') : 'none'
    }`,
  );
  lines.push('');
  lines.push(`## Linked Critical Tests (${m.tests.length})`);
  lines.push(`- ${summarizeList(m.tests, 12)}`);
  lines.push('');
  return lines.join('\n');
}

function renderFrontendCard(f) {
  const lines = [];
  lines.push(`# Frontend Map: \`${f.name}\``);
  lines.push('');
  lines.push('> Generated by `node scripts/generate-project-maps.mjs --write`. Do not hand-edit.');
  lines.push('');
  lines.push(
    `- **Path:** \`frontend/src/features/${f.name}/\` | **SCC:** ${f.inScc ? 'in FE SCC' : 'DAG-clean'} | **Files:** ${f.fileCount} TS/TSX`,
  );
  lines.push(
    `- **BE Counterparts:** ${
      f.beCounterparts.length ? f.beCounterparts.map((b) => `[${b}](../backend/${b}.md)`).join(', ') : 'none'
    }`,
  );
  lines.push('');
  lines.push('## Key Files & Public Door');
  lines.push(`- **Public \`index.ts\` (${f.indexExports.length}):** ${summarizeList(f.indexExports, 12)}`);
  lines.push(`- **Pages (${f.pages.length}):** ${summarizeList(f.pages, 10)}`);
  lines.push(`- **API Clients (${f.apis.length}):** ${summarizeList(f.apis, 10)}`);
  lines.push(`- **Top Hooks (${f.hooks.length}):** ${summarizeList(f.hooks, 10)}`);
  lines.push(`- **Subdirs:** ${summarizeList(f.subdirs, 12, false)}`);
  lines.push('');
  lines.push('## Feature Neighbors');
  lines.push(
    `- **Outbound (${f.outbound.length}):** ${
      f.outbound.length ? f.outbound.map((e) => `\`${e.target}\` (${e.count})`).join(', ') : 'none'
    }`,
  );
  lines.push(
    `- **Inbound (${f.inbound.length}):** ${
      f.inbound.length ? f.inbound.map((e) => `\`${e.source}\` (${e.count})`).join(', ') : 'none'
    }`,
  );
  lines.push('');
  lines.push(`## Linked Feature Tests (${f.tests.length})`);
  lines.push(`- ${summarizeList(f.tests, 12)}`);
  lines.push('');
  return lines.join('\n');
}

function renderIndexReadme(data) {
  const lines = [];
  lines.push('# Z-Systems — Hierarchical Project Maps (Layer 0)');
  lines.push('');
  lines.push(
    '> Generated deterministically by `node scripts/generate-project-maps.mjs --write` and pinned by `backend/test/critical/project-maps.spec.ts`. Do not hand-edit.',
  );
  lines.push('');
  lines.push('**Token-Saving Navigation Protocol:** Start here (Layer 0) -> open ONLY the target module card(s) under `backend/` or `frontend/` (Layer 1) -> read the exact source files. Cross-check [ENGINE_MAP.md](../ENGINE_MAP.md) for canonical money engines and [DB_TABLE_IMPACT.md](../DB_TABLE_IMPACT.md) before editing any `[FIN]` table. Pack a task slice for another session via `node scripts/pack-context.mjs --be <mod> --fe <feat> --task "..."`.');
  lines.push('');
  lines.push(`## Backend Modules (${data.beModules.length})`);
  lines.push('');
  lines.push('| Module | Tier | SCC | Files | Routes | Tables W/R | FE Counterparts |');
  lines.push('| --- | --- | --- | ---: | ---: | --- | --- |');
  for (const name of data.beModules) {
    const m = data.beData[name];
    const fe = m.feCounterparts.length ? m.feCounterparts.join(', ') : '—';
    lines.push(
      `| [\`${name}\`](backend/${name}.md) | ${m.tier} | ${m.inScc ? 'SCC' : 'DAG'} | ${m.fileCount} | ${m.totalRoutes} | ${m.writes.length}/${m.reads.length} | ${fe} |`,
    );
  }
  lines.push('');
  lines.push(`## Frontend Features (${data.feFeatures.length})`);
  lines.push('');
  lines.push('| Feature | SCC | Files | Pages | APIs | Specs | BE Counterparts |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | --- |');
  for (const name of data.feFeatures) {
    const f = data.feData[name];
    const be = f.beCounterparts.length ? f.beCounterparts.join(', ') : '—';
    lines.push(
      `| [\`${name}\`](frontend/${name}.md) | ${f.inScc ? 'SCC' : 'DAG'} | ${f.fileCount} | ${f.pages.length} | ${f.apis.length} | ${f.tests.length} | ${be} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function generateExpectedFiles(repoRoot = REPO_ROOT) {
  const data = buildAllProjectMaps(repoRoot);
  const files = new Map();
  files.set('docs/maps/README.md', renderIndexReadme(data));
  for (const mod of data.beModules) {
    files.set(`docs/maps/backend/${mod}.md`, renderBackendCard(data.beData[mod]));
  }
  for (const feat of data.feFeatures) {
    files.set(`docs/maps/frontend/${feat}.md`, renderFrontendCard(data.feData[feat]));
  }
  return { data, files };
}

function collectDiskMapFiles(mapsDir) {
  const found = [];
  if (!fs.existsSync(mapsDir)) return found;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(path.relative(REPO_ROOT, full).split(path.sep).join('/'));
    }
  };
  walk(mapsDir);
  return asciiSort(found);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const args = new Set(process.argv.slice(2));
  const { data, files } = generateExpectedFiles(REPO_ROOT);

  if (args.has('--json')) {
    process.stdout.write(JSON.stringify(data));
    process.exit(0);
  }

  if (args.has('--write')) {
    fs.mkdirSync(path.join(MAPS_DIR, 'backend'), { recursive: true });
    fs.mkdirSync(path.join(MAPS_DIR, 'frontend'), { recursive: true });
    for (const [rel, content] of files.entries()) {
      fs.writeFileSync(path.join(REPO_ROOT, rel), content, 'utf8');
    }
    // Remove orphan files if any module/feature was deleted
    const diskFiles = collectDiskMapFiles(MAPS_DIR);
    for (const rel of diskFiles) {
      if (!files.has(rel)) fs.unlinkSync(path.join(REPO_ROOT, rel));
    }
    const maxCardLines = Math.max(
      ...[...files.entries()].filter(([k]) => k !== 'docs/maps/README.md').map(([, v]) => v.split('\n').length),
    );
    console.log(
      `Wrote ${files.size} map files under docs/maps/ (index=${files.get('docs/maps/README.md').split('\n').length}L, maxCard=${maxCardLines}L)`,
    );
    process.exit(0);
  }

  if (args.has('--check')) {
    const errors = [];
    const diskFiles = collectDiskMapFiles(MAPS_DIR);
    const diskSet = new Set(diskFiles);
    for (const [rel, expected] of files.entries()) {
      if (!diskSet.has(rel)) {
        errors.push(`missing map file: ${rel}`);
        continue;
      }
      const actual = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
      if (actual !== expected) {
        errors.push(`out-of-sync map file: ${rel}`);
      }
    }
    for (const rel of diskFiles) {
      if (!files.has(rel)) errors.push(`orphan map file: ${rel}`);
    }
    if (errors.length > 0) {
      console.error(
        `Project maps drift detected (${errors.length} issue(s)). Run: npm run maps:update\n` +
          errors.slice(0, 20).join('\n'),
      );
      process.exit(1);
    }
    console.log(`docs/maps/ matches live codebase (${files.size} files verified)`);
    process.exit(0);
  }

  console.log('Usage: node scripts/generate-project-maps.mjs [--write | --check | --json]');
}
