#!/usr/bin/env node
/**
 * Compact Context Packer for Z-Systems AI sessions (Claude / Antigravity / Gemini).
 *
 * Assembles a tight, token-efficient markdown pack from docs/maps/ Layer-1 cards,
 * relevant slices of docs/DB_TABLE_IMPACT.md and docs/ENGINE_MAP.md, optional
 * 1st-degree neighbor summaries, and optional explicit source files.
 *
 * Never commit generated packs (save under .context-packs/, which is gitignored).
 *
 * Usage:
 *   node scripts/pack-context.mjs --be delivery-reps,sales --fe pos --task "describe task"
 *   node scripts/pack-context.mjs --be sales --fe pos --with-neighbors --save
 *   node scripts/pack-context.mjs --be sales --include backend/src/modules/sales/sales.controller.ts --out .context-packs/sales.md
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGET_TABLES as FINANCIAL_TABLES } from './generate-db-table-impact.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MAPS_DIR = path.join(REPO_ROOT, 'docs', 'maps');
const IMPACT_DOC = path.join(REPO_ROOT, 'docs', 'DB_TABLE_IMPACT.md');
const ENGINE_MAP_DOC = path.join(REPO_ROOT, 'docs', 'ENGINE_MAP.md');

function parseArgs(argv) {
  const opts = {
    be: [],
    fe: [],
    include: [],
    task: '',
    withNeighbors: false,
    out: '',
    save: false,
    statsOnly: false,
  };
  const pushCsv = (arr, raw) => {
    for (const part of String(raw || '').split(',')) {
      const clean = part.trim();
      if (clean && !arr.includes(clean)) arr.push(clean);
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--be') pushCsv(opts.be, argv[++i]);
    else if (a === '--fe') pushCsv(opts.fe, argv[++i]);
    else if (a === '--include') pushCsv(opts.include, argv[++i]);
    else if (a === '--task') opts.task = String(argv[++i] ?? '').trim();
    else if (a === '--with-neighbors') opts.withNeighbors = true;
    else if (a === '--out') opts.out = String(argv[++i] ?? '').trim();
    else if (a === '--save') opts.save = true;
    else if (a === '--stats-only') opts.statsOnly = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node scripts/pack-context.mjs --be <mod1,mod2> --fe <feat1,feat2> [--task "..."] [--with-neighbors] [--include <path,...>] [--save | --out <file>] [--stats-only]',
      );
      process.exit(0);
    }
  }
  return opts;
}

function readCard(side, name) {
  const filePath = path.join(MAPS_DIR, side, `${name}.md`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing map card: docs/maps/${side}/${name}.md (check name or run: npm run maps:update)`);
  }
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').trim();
}

function extractFinTablesFromCards(beCardTexts) {
  const written = new Set();
  const readOnly = new Set();
  for (const text of beCardTexts) {
    const wLine = text.split('\n').find((l) => l.startsWith('- **Writes'));
    const rLine = text.split('\n').find((l) => l.startsWith('- **Reads'));
    for (const t of FINANCIAL_TABLES) {
      if (wLine && wLine.includes(`\`${t}\`[FIN]`)) written.add(t);
      if (rLine && rLine.includes(`\`${t}\`[FIN]`)) readOnly.add(t);
    }
  }
  return {
    written: [...written].sort(),
    touched: [...new Set([...written, ...readOnly])].sort(),
  };
}

function extractNeighborsFromCard(cardText) {
  const names = new Set();
  for (const line of cardText.split('\n')) {
    if (line.startsWith('- **Outbound') || line.startsWith('- **Inbound')) {
      for (const m of line.matchAll(/`([a-z0-9-]+)`\s*\(\d+\)/g)) names.add(m[1]);
    }
  }
  return [...names].sort();
}

function extractDbImpactSlice(tables) {
  if (tables.length === 0 || !fs.existsSync(IMPACT_DOC)) return null;
  const doc = fs.readFileSync(IMPACT_DOC, 'utf8').replace(/\r\n/g, '\n');
  const lines = doc.split('\n');
  const out = [];
  out.push('## Targeted Financial Table Impact (from `docs/DB_TABLE_IMPACT.md`)');
  out.push('');
  out.push('| Table | Writer Modules | Write Sites (Files) | Admin | Reader Modules | Read Sites (Files) |');
  out.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const t of tables) {
    const row = lines.find((l) => l.startsWith(`| \`${t}\` |`));
    if (row) out.push(row);
  }
  out.push('');
  for (const t of tables) {
    const headingIdx = lines.indexOf(`## \`${t}\``);
    if (headingIdx < 0) continue;
    const writerLine = lines[headingIdx + 2] || '';
    const readerLine = lines[headingIdx + 3] || '';
    out.push(`### \`${t}\``);
    if (writerLine.startsWith('- **Business writer')) out.push(writerLine);
    if (readerLine.startsWith('- **Business reader')) out.push(readerLine);
  }
  return out.join('\n');
}

function extractEngineMapBrief() {
  if (!fs.existsSync(ENGINE_MAP_DOC)) return null;
  const lines = fs.readFileSync(ENGINE_MAP_DOC, 'utf8').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  out.push('## Canonical Financial Engines & Forbidden Patterns (brief from `docs/ENGINE_MAP.md`)');
  out.push('');
  out.push('| Domain | Canonical Engine | Status |');
  out.push('| --- | --- | --- |');
  for (const line of lines) {
    if (!line.startsWith('| ') || line.startsWith('| Domain |') || line.startsWith('|---')) continue;
    const cells = line
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);
    if (cells.length >= 3) {
      const statusWord = cells[2].split(/[:.;]/)[0].trim();
      out.push(`| ${cells[0]} | ${cells[1]} | ${statusWord} |`);
    }
  }
  const fpIdx = lines.indexOf('## Forbidden patterns (guarded)');
  if (fpIdx >= 0) {
    out.push('');
    out.push('**Guarded Forbidden Patterns:**');
    for (let i = fpIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('## ')) break;
      if (/^\d+\.\s/.test(l)) out.push(`- ${l}`);
    }
  }
  return out.join('\n');
}

function summarizeNeighborCard(side, name) {
  const p = path.join(MAPS_DIR, side, `${name}.md`);
  if (!fs.existsSync(p)) return null;
  const lines = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n').split('\n');
  const meta = lines.find((l) => l.startsWith('- **Path:**')) || '';
  const writes = lines.find((l) => l.startsWith('- **Writes')) || '';
  return `- \`${side}/${name}\`: ${meta.replace(/^- /, '')}${writes ? ` | ${writes.replace(/^- /, '')}` : ''}`;
}

function estimateTokens(text) {
  // Practical approximation across English code + Arabic prose (~3.7 chars/token)
  return Math.ceil(text.length / 3.7);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.be.length === 0 && opts.fe.length === 0 && opts.include.length === 0) {
    console.error('Provide at least one --be <mod>, --fe <feat>, or --include <file>. Use --help for usage.');
    process.exit(1);
  }

  const sections = [];
  const sectionNames = [];

  const header = [];
  header.push('# Z-Systems Scoped Context Pack');
  header.push('');
  if (opts.task) header.push(`- **Task:** ${opts.task}`);
  if (opts.be.length) header.push(`- **Backend Targets:** ${opts.be.map((m) => `\`${m}\``).join(', ')}`);
  if (opts.fe.length) header.push(`- **Frontend Targets:** ${opts.fe.map((f) => `\`${f}\``).join(', ')}`);
  header.push(
    '- **Active Guardrails:** Never widen SCCs or import Tier-2 (`hr`, `maritime-freight`, `contracting`) into Tier-1 (`module-boundary.spec.ts`); never add direct writes to the 7 `[FIN]` tables (`financial-tables-writes.spec.ts`); run `npm run maps:update` if files/routes/tables/imports change.',
  );
  sections.push(header.join('\n'));
  sectionNames.push('Header & Guardrail Brief');

  const beCards = [];
  for (const mod of opts.be) {
    const text = readCard('backend', mod);
    beCards.push({ name: mod, text });
    sections.push(text);
    sectionNames.push(`Backend Map: ${mod}`);
  }

  const feCards = [];
  for (const feat of opts.fe) {
    const text = readCard('frontend', feat);
    feCards.push({ name: feat, text });
    sections.push(text);
    sectionNames.push(`Frontend Map: ${feat}`);
  }

  const fin = extractFinTablesFromCards(beCards.map((c) => c.text));
  if (fin.touched.length > 0) {
    const impactSlice = extractDbImpactSlice(fin.touched);
    if (impactSlice) {
      sections.push(impactSlice);
      sectionNames.push(`DB Table Impact (${fin.touched.join(', ')})`);
    }
    const engineBrief = extractEngineMapBrief();
    if (engineBrief) {
      sections.push(engineBrief);
      sectionNames.push('Canonical Engines Brief (ENGINE_MAP.md)');
    }
  }

  if (opts.withNeighbors) {
    const neighborLines = ['## 1st-Degree Neighbor Summaries', ''];
    const selectedBe = new Set(opts.be);
    const selectedFe = new Set(opts.fe);
    const beN = new Set();
    const feN = new Set();
    for (const c of beCards) {
      for (const n of extractNeighborsFromCard(c.text)) if (!selectedBe.has(n)) beN.add(n);
    }
    for (const c of feCards) {
      for (const n of extractNeighborsFromCard(c.text)) if (!selectedFe.has(n)) feN.add(n);
    }
    for (const n of [...beN].sort()) {
      const s = summarizeNeighborCard('backend', n);
      if (s) neighborLines.push(s);
    }
    for (const n of [...feN].sort()) {
      const s = summarizeNeighborCard('frontend', n);
      if (s) neighborLines.push(s);
    }
    if (neighborLines.length > 2) {
      sections.push(neighborLines.join('\n'));
      sectionNames.push(`1st-Degree Neighbors (${beN.size} BE, ${feN.size} FE)`);
    }
  }

  for (const rel of opts.include) {
    const abs = path.resolve(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) throw new Error(`Included file does not exist: ${rel}`);
    const ext = path.extname(rel).slice(1) || 'txt';
    const content = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
    sections.push(`## Source File: \`${rel}\`\n\n\`\`\`${ext}\n${content.trimEnd()}\n\`\`\``);
    sectionNames.push(`Source: ${rel}`);
  }

  const pack = `${sections.join('\n\n---\n\n')}\n`;
  const stats = {
    lines: pack.split('\n').length,
    chars: pack.length,
    estimatedTokens: estimateTokens(pack),
    sections: sectionNames,
  };

  if (opts.save || opts.out) {
    const slug =
      [...opts.be, ...opts.fe]
        .join('-')
        .replace(/[^a-z0-9-]+/gi, '-')
        .slice(0, 60) || 'context-pack';
    const outPath = opts.out
      ? path.resolve(REPO_ROOT, opts.out)
      : path.join(REPO_ROOT, '.context-packs', `${slug}.md`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, pack, 'utf8');
    console.log(JSON.stringify({ savedTo: path.relative(REPO_ROOT, outPath).replace(/\\/g, '/'), ...stats }, null, 2));
    return;
  }

  if (opts.statsOnly) {
    console.log(JSON.stringify(stats, null, 2));
    return;
  }

  process.stderr.write(
    `[pack-context] lines=${stats.lines} chars=${stats.chars} ~tokens=${stats.estimatedTokens} sections=${stats.sections.length}\n`,
  );
  process.stdout.write(pack);
}

main();
