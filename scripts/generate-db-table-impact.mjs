#!/usr/bin/env node
/**
 * Shared scanner and deterministic generator for docs/DB_TABLE_IMPACT.md.
 *
 * Single source of truth used by:
 *   - CLI: node scripts/generate-db-table-impact.mjs --write
 *   - Drift check: node scripts/generate-db-table-impact.mjs --check
 *   - Guard spec: backend/test/critical/financial-tables-writes.spec.ts
 *     (--json for live repo scan, --scan-stdin for Fail-First self-tests)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const BACKEND_SRC = path.join(REPO_ROOT, 'backend', 'src');
export const DOC_PATH = path.join(REPO_ROOT, 'docs', 'DB_TABLE_IMPACT.md');

export const TARGET_TABLES = [
  'treasury_transactions',
  'customer_ledger',
  'supplier_ledger',
  'sales',
  'cashier_shifts',
  'journal_entries',
  'journal_entry_lines',
];

export function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  let state = 'code';
  while (i < n) {
    const c = source[i];
    const nxt = i + 1 < n ? source[i + 1] : '';
    if (state === 'code') {
      if (c === '/' && nxt === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (c === '/' && nxt === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        state = c;
        out += c;
        i += 1;
        continue;
      }
      out += c;
      i += 1;
    } else if (state === 'line') {
      if (c === '\n') {
        state = 'code';
        out += '\n';
      }
      i += 1;
    } else if (state === 'block') {
      if (c === '*' && nxt === '/') {
        state = 'code';
        i += 2;
        continue;
      }
      if (c === '\n') out += '\n';
      i += 1;
    } else {
      out += c;
      if (c === '\\') {
        if (i + 1 < n) {
          out += source[i + 1];
          i += 2;
          continue;
        }
      } else if (c === state) {
        state = 'code';
      }
      i += 1;
    }
  }
  return out;
}

export function scanSourceForTables(rawSource, tables = TARGET_TABLES) {
  const clean = stripComments(rawSource);
  // Mask DELETE FROM so raw SELECT/FROM reader matching never double-counts DELETE statements.
  const withoutDeleteFrom = clean.replace(/\bDELETE\s+FROM\b/gi, 'DELETE_MASK');
  const result = {};

  for (const t of tables) {
    const kyselyInsert = new RegExp(`\\.insertInto\\(\\s*['"]${t}(?:\\s+as\\s+\\w+)?['"]`, 'g');
    const kyselyUpdate = new RegExp(`\\.updateTable\\(\\s*['"]${t}(?:\\s+as\\s+\\w+)?['"]`, 'g');
    const kyselyDelete = new RegExp(`\\.deleteFrom\\(\\s*['"]${t}(?:\\s+as\\s+\\w+)?['"]`, 'g');
    const rawInsert = new RegExp(`\\bINSERT\\s+INTO\\s+(?:public\\.)?"?${t}"?(?![a-zA-Z0-9_])`, 'gi');
    const rawUpdate = new RegExp(
      `\\bUPDATE\\s+(?:public\\.)?"?${t}"?(?![a-zA-Z0-9_])\\s+(?:(?:AS\\s+)?[a-zA-Z_]\\w*\\s+)?SET\\b`,
      'gi',
    );
    const rawDelete = new RegExp(`\\bDELETE\\s+FROM\\s+(?:public\\.)?"?${t}"?(?![a-zA-Z0-9_])`, 'gi');

    const kIns = (clean.match(kyselyInsert) || []).length;
    const kUpd = (clean.match(kyselyUpdate) || []).length;
    const kDel = (clean.match(kyselyDelete) || []).length;
    const rIns = (clean.match(rawInsert) || []).length;
    const rUpd = (clean.match(rawUpdate) || []).length;
    const rDel = (clean.match(rawDelete) || []).length;

    const writeOps = [];
    if (kIns + rIns > 0) writeOps.push('insert');
    if (kUpd + rUpd > 0) writeOps.push('update');
    if (kDel + rDel > 0) writeOps.push('delete');
    const writes = kIns + kUpd + kDel + rIns + rUpd + rDel;

    const kyselySelect = new RegExp(`\\.selectFrom\\(\\s*['"]${t}(?:\\s+as\\s+\\w+)?['"]`, 'g');
    const kyselySelectArr = new RegExp(`\\.selectFrom\\(\\s*\\[[^\\]]*['"]${t}(?:\\s+as\\s+\\w+)?['"]`, 'g');
    const kyselyJoin = new RegExp(`\\.(?:inner|left|right|full)Join\\(\\s*['"]${t}(?:\\s+as\\s+\\w+)?['"]`, 'g');
    const rawRead = new RegExp(`\\b(?:FROM|JOIN)\\s+(?:public\\.)?"?${t}"?(?![a-zA-Z0-9_])`, 'gi');

    const kSel = (clean.match(kyselySelect) || []).length + (clean.match(kyselySelectArr) || []).length;
    const kJoin = (clean.match(kyselyJoin) || []).length;
    const rRead = (withoutDeleteFrom.match(rawRead) || []).length;

    const readOps = [];
    if (kSel > 0) readOps.push('select');
    if (kJoin > 0) readOps.push('join');
    if (rRead > 0) readOps.push('raw-sql');
    const reads = kSel + kJoin + rRead;

    if (writes > 0 || reads > 0) {
      result[t] = { writes, writeOps, reads, readOps };
    }
  }

  return result;
}

function walkBackendTsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walkBackendTsFiles(full, out);
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.test.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

export function ownerOf(relPosix) {
  let m = relPosix.match(/^backend\/src\/modules\/([^/]+)\//);
  if (m) return `modules/${m[1]}`;
  m = relPosix.match(/^backend\/src\/core\/([^/]+)\//);
  if (m) return `core/${m[1]}`;
  m = relPosix.match(/^backend\/src\/common\/([^/]+)\//);
  if (m) return `common/${m[1]}`;
  m = relPosix.match(/^backend\/src\/([^/]+)\//);
  if (m) return m[1];
  return 'root';
}

export function isAdminUtility(relPosix) {
  return /demo-data|backup|tenant-transfer|wipe|reset-tenant|seed/i.test(relPosix);
}

export function scanRepoTables(repoRoot = REPO_ROOT, tables = TARGET_TABLES) {
  const backendSrc = path.join(repoRoot, 'backend', 'src');
  const files = walkBackendTsFiles(backendSrc)
    .map((full) => ({
      full,
      rel: path.relative(repoRoot, full).split(path.sep).join('/'),
    }))
    .filter(
      ({ rel }) =>
        !rel.startsWith('backend/src/database/migrations/') &&
        !rel.startsWith('backend/src/database/legacy-migration/') &&
        !rel.endsWith('database.types.ts'),
    )
    .sort((a, b) => a.rel.localeCompare(b.rel));

  const perTable = {};
  for (const t of tables) {
    perTable[t] = {
      businessWriters: [],
      adminWriters: [],
      businessReaders: [],
      adminReaders: [],
    };
  }

  for (const { full, rel } of files) {
    const raw = fs.readFileSync(full, 'utf8');
    const hits = scanSourceForTables(raw, tables);
    const owner = ownerOf(rel);
    const admin = isAdminUtility(rel);
    for (const [t, info] of Object.entries(hits)) {
      if (info.writes > 0) {
        const targetList = admin ? perTable[t].adminWriters : perTable[t].businessWriters;
        targetList.push({ owner, file: rel, count: info.writes, ops: info.writeOps });
      }
      if (info.reads > 0) {
        const targetList = admin ? perTable[t].adminReaders : perTable[t].businessReaders;
        targetList.push({ owner, file: rel, count: info.reads, ops: info.readOps });
      }
    }
  }

  const summary = {};
  for (const t of tables) {
    const rec = perTable[t];
    const sortEntries = (arr) =>
      arr.sort((a, b) => a.owner.localeCompare(b.owner) || a.file.localeCompare(b.file));
    sortEntries(rec.businessWriters);
    sortEntries(rec.adminWriters);
    sortEntries(rec.businessReaders);
    sortEntries(rec.adminReaders);

    const uniqOwners = (arr) => [...new Set(arr.map((e) => e.owner))].sort();
    const sumCount = (arr) => arr.reduce((s, e) => s + e.count, 0);

    summary[t] = {
      businessWriterModules: uniqOwners(rec.businessWriters),
      businessWriteSites: sumCount(rec.businessWriters),
      businessWriteFiles: rec.businessWriters.length,
      adminWriterModules: uniqOwners(rec.adminWriters),
      adminWriteSites: sumCount(rec.adminWriters),
      businessReaderModules: uniqOwners(rec.businessReaders),
      businessReadSites: sumCount(rec.businessReaders),
      businessReadFiles: rec.businessReaders.length,
      adminReaderModules: uniqOwners(rec.adminReaders),
      adminReadSites: sumCount(rec.adminReaders),
      ...rec,
    };
  }

  return summary;
}

export function renderMarkdown(scan) {
  const lines = [];
  lines.push('# Shared Financial Tables — Read & Write Blast-Radius Map');
  lines.push('');
  lines.push(
    '> Generated deterministically by `node scripts/generate-db-table-impact.mjs --write` and verified by `backend/test/critical/financial-tables-writes.spec.ts`. Do not hand-edit.',
  );
  lines.push('');
  lines.push(
    'Scope: all non-spec `.ts` files under `backend/src/` excluding `database/migrations/`, `database/legacy-migration/`, and `database.types.ts`. Demo/wipe/backup/transfer utilities are separated from live business paths.',
  );
  lines.push('');
  lines.push('## Summary Matrix');
  lines.push('');
  lines.push(
    '| Table | Business Writer Modules | Business Write Sites (Files) | Admin/Demo Write Sites | Business Reader Modules | Business Read Sites (Files) |',
  );
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');

  for (const t of TARGET_TABLES) {
    const s = scan[t];
    lines.push(
      `| \`${t}\` | ${s.businessWriterModules.length} | ${s.businessWriteSites} (${s.businessWriteFiles}) | ${s.adminWriteSites} | ${s.businessReaderModules.length} | ${s.businessReadSites} (${s.businessReadFiles}) |`,
    );
  }

  for (const t of TARGET_TABLES) {
    const s = scan[t];
    lines.push('');
    lines.push(`## \`${t}\``);
    lines.push('');
    lines.push(
      `- **Business writer modules (${s.businessWriterModules.length}):** ${
        s.businessWriterModules.length ? s.businessWriterModules.map((m) => `\`${m}\``).join(', ') : 'none'
      }`,
    );
    lines.push(
      `- **Business reader modules (${s.businessReaderModules.length}):** ${
        s.businessReaderModules.length ? s.businessReaderModules.map((m) => `\`${m}\``).join(', ') : 'none'
      }`,
    );
    lines.push('');
    lines.push('### Business Writers');
    lines.push('');
    if (s.businessWriters.length === 0) {
      lines.push('_None._');
    } else {
      lines.push('| Owner | File | Sites | Ops |');
      lines.push('| --- | --- | ---: | --- |');
      for (const e of s.businessWriters) {
        lines.push(`| \`${e.owner}\` | \`${e.file}\` | ${e.count} | ${e.ops.join(', ')} |`);
      }
    }

    if (s.adminWriters.length > 0) {
      lines.push('');
      lines.push('### Admin / Demo-Wipe Writers');
      lines.push('');
      lines.push('| Owner | File | Sites | Ops |');
      lines.push('| --- | --- | ---: | --- |');
      for (const e of s.adminWriters) {
        lines.push(`| \`${e.owner}\` | \`${e.file}\` | ${e.count} | ${e.ops.join(', ')} |`);
      }
    }

    lines.push('');
    lines.push('### Business Readers');
    lines.push('');
    if (s.businessReaders.length === 0) {
      lines.push('_None._');
    } else {
      lines.push('| Owner | File | Sites | Ops |');
      lines.push('| --- | --- | ---: | --- |');
      for (const e of s.businessReaders) {
        lines.push(`| \`${e.owner}\` | \`${e.file}\` | ${e.count} | ${e.ops.join(', ')} |`);
      }
    }

    if (s.adminReaders.length > 0) {
      lines.push('');
      lines.push('### Admin / Demo-Wipe Readers');
      lines.push('');
      lines.push('| Owner | File | Sites | Ops |');
      lines.push('| --- | --- | ---: | --- |');
      for (const e of s.adminReaders) {
        lines.push(`| \`${e.owner}\` | \`${e.file}\` | ${e.count} | ${e.ops.join(', ')} |`);
      }
    }
  }

  lines.push('');
  return lines.join('\n');
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const args = new Set(process.argv.slice(2));

  if (args.has('--scan-stdin')) {
    const input = fs.readFileSync(0, 'utf8');
    const result = scanSourceForTables(input, TARGET_TABLES);
    process.stdout.write(JSON.stringify(result));
    process.exit(0);
  }

  const scan = scanRepoTables(REPO_ROOT, TARGET_TABLES);

  if (args.has('--json')) {
    process.stdout.write(JSON.stringify(scan));
    process.exit(0);
  }

  const expected = renderMarkdown(scan);

  if (args.has('--write')) {
    fs.writeFileSync(DOC_PATH, expected, 'utf8');
    console.log(`Wrote ${path.relative(REPO_ROOT, DOC_PATH)} (${expected.split('\n').length} lines)`);
    process.exit(0);
  }

  if (args.has('--check')) {
    if (!fs.existsSync(DOC_PATH)) {
      console.error('docs/DB_TABLE_IMPACT.md does not exist. Run: node scripts/generate-db-table-impact.mjs --write');
      process.exit(1);
    }
    const actual = fs.readFileSync(DOC_PATH, 'utf8').replace(/\r\n/g, '\n');
    if (actual !== expected) {
      console.error(
        'docs/DB_TABLE_IMPACT.md is out of sync with live backend/src scan. Run: node scripts/generate-db-table-impact.mjs --write',
      );
      process.exit(1);
    }
    console.log('docs/DB_TABLE_IMPACT.md matches live backend/src scan');
    process.exit(0);
  }

  console.log('Usage: node scripts/generate-db-table-impact.mjs [--write | --check | --json | --scan-stdin]');
}
