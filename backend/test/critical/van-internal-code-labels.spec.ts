// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * Internal code labels (INV-VAN-INTERNAL-CODE-LABELS, Round 9 P2 #3).
 *
 * THE GAP (#11, G4): five label maps fell through to the raw internal
 * code. The journal entries page and the cash-movement page showed the
 * van journal source types as raw codes; the treasury type map showed
 * the rep remittance type raw; the stock-movement register showed the
 * final-issue movement raw; and the rep financial-ledger badges
 * showed the overage and remittance entry types raw. The ledger
 * badge map even returned the raw code as the badge label.
 *
 * THE RULE: one shared label map is the single source for these
 * internal codes (plus their same-writer siblings, which the same
 * screens show), and all five maps fall through to it. Any code
 * still unmapped renders as "unknown type" and never as the raw
 * code, while an empty code still renders empty so the existing
 * empty displays are unchanged. The local maps keep their own
 * entries untouched — the shared map is only the fallthrough.
 *
 * HARNESS: the real pure shared module
 * (frontend/src/shared/lib/internal-code-labels.ts), imported
 * identically by the production call sites and this spec and
 * executed here (labels, fallthrough, empty, case handling), plus
 * source pins for the five call-site wirings. No DB, no DOM, no
 * React render: the live screens are verified by the frontend
 * suite in CI.
 *
 * RED-PROOF: before the fix this spec failed — the shared module
 * did not exist, the journal and cash-movement maps returned the
 * raw code, the treasury map returned the raw type, the stock
 * register returned the raw type, and the ledger badges returned
 * the raw code as the badge label.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node,
 * not ts-node, because it imports the frontend tree under ESM
 * ("type": "module") and ts-node's CJS loader refuses it — so its
 * imports MUST carry the explicit `.ts` extensions Node ESM
 * resolution needs. The backend tsconfig (CommonJS, no
 * allowImportingTsExtensions) rejects exactly those extensions
 * (TS5097), so type-checking this file would fail the repo
 * typecheck on import syntax alone. The file's value is its
 * runtime assertions; a passing run proves it, no type checking of
 * the spec file itself is needed. Do NOT "fix" this by dropping
 * the extensions (plain Node would fail to resolve) or by moving
 * the spec under ts-node (CJS require of the ESM helper fails).
 *
 * Run with plain Node from `backend/` (NOT ts-node):
 *   `node test/critical/van-internal-code-labels.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json: the new backend spec
 * is unwired by design, wiring is a separate step.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INTERNAL_CODE_LABELS,
  labelInternalCode,
  UNKNOWN_INTERNAL_CODE_LABEL,
  UNKNOWN_INTERNAL_CODE_LABEL_EN,
} from '../../../frontend/src/shared/lib/internal-code-labels.ts';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const NEW_INV = 'INV-VAN-INTERNAL-CODE-LABELS';

const REPO_ROOT = resolve(__dirname, '../../..');
const LABELS_PATH = resolve(REPO_ROOT, 'frontend/src/shared/lib/internal-code-labels.ts');
const JOURNAL_PATH = resolve(REPO_ROOT, 'frontend/src/features/accounting/pages/AccountingJournalEntriesPage.tsx');
const CASH_MOVEMENT_PATH = resolve(REPO_ROOT, 'frontend/src/features/accounting/pages/AccountingCashMovementPage.tsx');
const TREASURY_HELPERS_PATH = resolve(REPO_ROOT, 'frontend/src/features/treasury/lib/treasury-page.helpers.ts');
const STOCK_REGISTER_PATH = resolve(REPO_ROOT, 'frontend/src/features/inventory/components/StockMovementRegister.tsx');
const LEDGER_BADGES_PATH = resolve(
  REPO_ROOT,
  'frontend/src/features/delivery-reps/components/van-financial-ledger/ledger-badges.ts',
);

async function main(): Promise<void> {
  // 1. Journal codes — Arabic labels, from the system's own journal
  // wording (field collection, trip settlement, van load/unload).
  {
    assert.equal(labelInternalCode('van_field_collection'), 'تحصيل ميداني');
    assert.equal(labelInternalCode('van_trip_settlement'), 'تسوية رحلة');
    assert.equal(labelInternalCode('van_load_transfer'), 'تحميل سيارة توزيع');
    assert.equal(labelInternalCode('van_unload_transfer'), 'تفريغ سيارة توزيع');
    assert.equal(labelInternalCode('van_field_return'), 'مرتجع ميداني');
    assert.equal(labelInternalCode('van_damaged_swap'), 'استبدال تالف');
    assert.equal(labelInternalCode('delivery_rep_settlement'), 'تسوية مندوب توصيل');
  }

  // 2. Journal codes — English labels (the journal page is bilingual).
  {
    assert.equal(labelInternalCode('van_field_collection', true), 'Field Collection');
    assert.equal(labelInternalCode('van_trip_settlement', true), 'Trip Settlement');
    assert.equal(labelInternalCode('van_load_transfer', true), 'Van Load Transfer');
    assert.equal(labelInternalCode('van_unload_transfer', true), 'Van Unload Transfer');
    assert.equal(labelInternalCode('van_field_return', true), 'Field Return');
    assert.equal(labelInternalCode('van_damaged_swap', true), 'Damaged Swap');
    assert.equal(labelInternalCode('delivery_rep_settlement', true), 'Delivery Rep Settlement');
  }

  // 3. Treasury code — the rep remittance the settlement writes.
  {
    assert.equal(labelInternalCode('rep_cash_remittance'), 'توريد نقدية مندوب');
    assert.equal(labelInternalCode('rep_cash_remittance', true), 'Rep Cash Remittance');
  }

  // 4. Stock-movement codes — the final issue and its reversal.
  {
    assert.equal(labelInternalCode('transfer_final_issue'), 'صرف نهائي');
    assert.equal(labelInternalCode('transfer_final_issue', true), 'Final Issue');
    assert.equal(labelInternalCode('transfer_final_issue_reversal'), 'عكس صرف نهائي');
    assert.equal(labelInternalCode('transfer_final_issue_reversal', true), 'Final Issue Reversal');
  }

  // 5. Ledger badges — the rep-ledger entry types the badge map
  // showed raw (both are written by trip settlement).
  {
    assert.equal(labelInternalCode('stock_overage'), 'فائض بضاعة ومخزون');
    assert.equal(labelInternalCode('stock_overage', true), 'Stock Overage');
    assert.equal(labelInternalCode('cash_remittance'), 'توريد نقدية مندوب');
    assert.equal(labelInternalCode('cash_remittance', true), 'Rep Cash Remittance');
  }

  // 6. Fallthrough — an unmapped code never renders raw.
  {
    assert.equal(UNKNOWN_INTERNAL_CODE_LABEL, 'نوع غير معروف');
    assert.equal(UNKNOWN_INTERNAL_CODE_LABEL_EN, 'Unknown type');
    assert.equal(labelInternalCode('van_future_code_xyz'), 'نوع غير معروف');
    assert.equal(labelInternalCode('van_future_code_xyz', true), 'Unknown type');
    assert.notEqual(
      labelInternalCode('van_future_code_xyz'),
      'van_future_code_xyz',
      'the fallthrough must never echo the raw code',
    );
  }

  // 7. Empty code stays empty — the existing empty displays
  // (journal blank, cash-movement dash, stock "movement") are
  // unchanged by the shared fallthrough.
  {
    assert.equal(labelInternalCode(''), '');
    assert.equal(labelInternalCode(undefined), '');
    assert.equal(labelInternalCode(null), '');
    assert.equal(labelInternalCode('', true), '');
  }

  // 8. Lookup is case- and whitespace-insensitive — a code that
  // arrives capitalised or padded still resolves to its label.
  {
    assert.equal(labelInternalCode('VAN_FIELD_COLLECTION'), 'تحصيل ميداني');
    assert.equal(labelInternalCode('  van_trip_settlement  '), 'تسوية رحلة');
  }

  // 9. Every mapped code has real Arabic + English labels, never
  // the raw code itself.
  {
    const keys = Object.keys(INTERNAL_CODE_LABELS);
    assert.ok(keys.length >= 140, `the full inventory must be mapped, got ${keys.length}`);
    for (const key of keys) {
      assert.ok(INTERNAL_CODE_LABELS[key].ar.trim().length > 0, `${key} must have an Arabic label`);
      assert.ok(INTERNAL_CODE_LABELS[key].en.trim().length > 0, `${key} must have an English label`);
      assert.notEqual(INTERNAL_CODE_LABELS[key].ar, key, `${key} must not label itself with the raw code`);
    }
    // Spot labels for the codes the live trial showed unknown.
    assert.equal(labelInternalCode('inventory_adjustment'), 'تسوية مخزون');
    assert.equal(labelInternalCode('supplier_bill'), 'فاتورة مورد');
    assert.equal(labelInternalCode('sale_return_refund'), 'استرداد مرتجع مبيعات');
    assert.equal(labelInternalCode('rep_shortage_waiver'), 'إعفاء عجز مندوب');
    assert.equal(labelInternalCode('pdc_cheque_deposit'), 'إيداع شيك');
    assert.equal(labelInternalCode('treasury_transfer'), 'تحويل خزنة');
  }

  // 9b. Writer inventory: every source_type / txn_type literal the
  // backend writers emit (property literals incl. ternaries,
  // sourceType assignments, positional treasury writers) plus the
  // dynamic families must resolve to a real label — a new written
  // code fails here instead of silently rendering unknown/raw.
  {
    const written = new Set();
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'migrations' && entry.name !== 'legacy-migration') walk(full);
        } else if (entry.name.endsWith('.ts')) {
          const src = readFileSync(full, 'utf8');
          // Property RHS up to the first comma (ternary branches
          // included); comparison operands are not written codes.
          const collect = (rhs) => {
            const expr = rhs
              .split(',')[0]
              .replace(/===?\s*'[a-z][a-z0-9_]*'/g, '')
              .replace(/!==?\s*'[a-z][a-z0-9_]*'/g, '');
            for (const lit of expr.matchAll(/'([a-z][a-z0-9_]*)'/g)) written.add(lit[1]);
          };
          for (const match of src.matchAll(/\b(?:sourceType|source_type|txnType|txn_type)\s*:\s*([^\n]+)/g))
            collect(match[1]);
          for (const match of src.matchAll(/\bsourceType\s*=(?!=)\s*([^\n]+)/g)) collect(match[1]);
          for (const match of src.matchAll(/addTreasury(?:Payment)?Transaction\(/g)) {
            const seg = src.slice(match.index + match[0].length, match.index + match[0].length + 400);
            const args = [];
            let depth = 0;
            let cur = '';
            for (const ch of seg) {
              if ('([{'.includes(ch)) depth += 1;
              if (')]}'.includes(ch)) {
                if (depth === 0) break;
                depth -= 1;
              }
              if (ch === ',' && depth === 0) {
                args.push(cur);
                cur = '';
              } else cur += ch;
            }
            args.push(cur);
            const second = (args[1] || '').trim().match(/^'([a-z][a-z0-9_]*)'$/);
            if (second) written.add(second[1]);
          }
        }
      }
    };
    walk(resolve(REPO_ROOT, 'backend/src'));
    // Dynamic families: cash_drawer_<movement>, pdc_cheque_<action>,
    // maritime_container_deposit_<event>.
    for (const code of [
      'cash_drawer_cash_in',
      'cash_drawer_cash_out',
      'cash_drawer_safe_drop',
      'cash_drawer_safe_replenishment',
      'pdc_cheque_cancel',
      'pdc_cheque_return',
      'maritime_container_deposit_open',
      'maritime_container_deposit_refund',
      'maritime_container_deposit_forfeit',
    ])
      written.add(code);
    assert.ok(written.size >= 110, `writer scan must find the inventory, got ${written.size}`);
    const unlabelled = [...written].filter((code) => labelInternalCode(code) === UNKNOWN_INTERNAL_CODE_LABEL);
    assert.deepEqual(unlabelled, [], `written codes without a label: ${unlabelled.join(', ')}`);
  }

  // 9c. Generic journal reversal of a mapped code derives its
  // label from the base; reversal of an unmapped code stays unknown.
  {
    assert.equal(labelInternalCode('van_field_collection_reversal'), 'عكس تحصيل ميداني');
    assert.equal(labelInternalCode('supplier_payment_reversal'), 'عكس سداد مورد');
    assert.equal(labelInternalCode('nope_xyz_reversal'), 'نوع غير معروف');
  }

  // 10. Journal page wiring: both language branches fall through
  // to the shared map, and the raw-code return is gone.
  {
    const src = readFileSync(JOURNAL_PATH, 'utf8');
    assert.ok(
      src.includes("from '@/shared/lib/internal-code-labels'"),
      'the journal page must import the shared label map',
    );
    assert.ok(src.includes('labelInternalCode(sourceType'), 'the journal map must fall through to the shared map');
    assert.ok(!src.includes("return sourceType || '';"), 'the raw-code fallthrough must be gone from the journal map');
    assert.ok(
      src.includes("if (sourceType === 'sale') return 'بيع';"),
      'the local journal entries must stay untouched',
    );
  }

  // 11. Cash-movement wiring: the dash for an empty code stays,
  // the raw-code return is gone.
  {
    const src = readFileSync(CASH_MOVEMENT_PATH, 'utf8');
    assert.ok(
      src.includes("from '@/shared/lib/internal-code-labels'"),
      'the cash-movement page must import the shared label map',
    );
    assert.ok(
      src.includes('labelInternalCode(sourceType'),
      'the cash-movement map must fall through to the shared map',
    );
    assert.ok(!src.includes("return sourceType || '-';"), 'the raw-code fallthrough must be gone from cash movement');
  }

  // 12. Treasury wiring: the type map falls through to the shared
  // map instead of echoing the raw type.
  {
    const src = readFileSync(TREASURY_HELPERS_PATH, 'utf8');
    assert.ok(
      src.includes("from '@/shared/lib/internal-code-labels'"),
      'the treasury helpers must import the shared label map',
    );
    assert.ok(src.includes('labelInternalCode(type)'), 'the treasury map must fall through to the shared map');
    assert.ok(!src.includes('return map[type] || type;'), 'the raw-type fallthrough must be gone from treasury');
    assert.ok(src.includes("if (!type) return '—';"), 'the empty-type dash must stay');
    assert.ok(
      src.includes("'sale_return_refund': 'استرداد مرتجع مبيعات'"),
      'treasury map must label the sale-return refund',
    );
  }

  // 13. Stock-register wiring: the movement pill falls through to
  // the shared map, the "movement" fallback for an empty type stays.
  {
    const src = readFileSync(STOCK_REGISTER_PATH, 'utf8');
    assert.ok(
      src.includes("from '@/shared/lib/internal-code-labels'"),
      'the stock register must import the shared label map',
    );
    assert.ok(src.includes('labelInternalCode(type)'), 'the movement map must fall through to the shared map');
    assert.ok(
      !src.includes('movementLabels[type] || type'),
      'the raw-type fallthrough must be gone from the stock register',
    );
    assert.ok(src.includes("transfer_send: 'إذن صرف تحويل'"), 'the local movement entries must stay untouched');
  }

  // 14. Ledger-badges wiring: the badge default label comes from
  // the shared map, never the raw entry type.
  {
    const src = readFileSync(LEDGER_BADGES_PATH, 'utf8');
    assert.ok(
      src.includes("from '@/shared/lib/internal-code-labels'"),
      'the ledger badges must import the shared label map',
    );
    assert.ok(src.includes('labelInternalCode(type)'), 'the badge map must fall through to the shared map');
    assert.ok(!src.includes('label: type,'), 'the raw-code badge label must be gone');
    assert.ok(src.includes("case 'cash_shortage':"), 'the existing badge entries must stay untouched');
  }

  // 15. The shared module itself is pure — no imports — so the
  // backend spec and every frontend call site load the same code
  // with no alias or runtime dependency.
  {
    const src = readFileSync(LABELS_PATH, 'utf8');
    assert.ok(!/^import\s/m.test(src), 'the shared label module must have no imports');
    assert.ok(!src.includes('export default'), 'the shared label module must use named exports only');
  }

  // 16. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard-tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the sibling P2 spec does.)
  {
    const invariants = readFileSync(resolve(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  // 17. Returns treasury/ledger notes are Arabic at the call sites
  // (the raw English note showed verbatim as the treasury بيان).
  {
    const saleReturn = readFileSync(
      resolve(REPO_ROOT, 'backend/src/modules/returns/returns-sale-return.service.ts'),
      'utf8',
    );
    assert.ok(!saleReturn.includes("'sale return ' + returnDocNo"), 'English sale-return note must be gone');
    assert.ok(saleReturn.includes('مرتجع بيع ${returnDocNo}'), 'Arabic sale-return note must be written');
    const purchaseReturn = readFileSync(
      resolve(REPO_ROOT, 'backend/src/modules/returns/returns-purchase-return.service.ts'),
      'utf8',
    );
    assert.ok(
      !purchaseReturn.includes("'purchase return ' + returnDocNo"),
      'English purchase-return note must be gone',
    );
    assert.ok(purchaseReturn.includes('مرتجع شراء ${returnDocNo}'), 'Arabic purchase-return note must be written');
  }

  console.log('van-internal-code-labels: all cases passed');
}

main()
  .then(async () => {
    console.log('van-internal-code-labels: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
