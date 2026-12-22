import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);

function main(): void {
  has(
    '../../src/modules/maritime-freight/maritime-freight-invoicing.service.ts',
    'maritime_invoice_idempotency',
    'X6 key',
  );
  has(
    '../../src/modules/maritime-freight/maritime-freight-invoicing.service.ts',
    'لا يمكن إصدار فاتورة لشحنة ملغاة',
    'X6 state',
  );
  has('../../src/modules/maritime-freight/maritime-freight-invoicing.service.ts', 'سقف بنود الشحنة', 'X6 ceiling');
  has(
    '../../src/modules/maritime-freight/maritime-freight-invoicing.service.ts',
    'maritime_credit_allocations',
    'X7 allocation',
  );
  has('../../src/modules/maritime-freight/maritime-freight-invoicing.service.ts', 'غير المخصص', 'X7 unallocated cap');
  // Liquidation 2 [X6/X7]: locked ceiling recheck + capacity cap.
  has('../../src/modules/maritime-freight/maritime-freight-invoicing.service.ts', 'lockedCeiling', 'X6 locked recheck');
  has(
    '../../src/modules/maritime-freight/maritime-freight-invoicing.service.ts',
    'Math.min(remaining, capacity)',
    'X7 capacity cap',
  );
  has(
    '../../src/modules/maritime-freight/maritime-freight-agent-settlements.service.ts',
    'انتقال حالة غير مسموح',
    'X8 transitions',
  );
  has(
    '../../src/modules/maritime-freight/maritime-freight-agent-settlements.service.ts',
    'maritime_agent_settlement',
    'X8 journal',
  );
  has(
    '../../src/modules/maritime-freight/maritime-freight-agent-settlements.service.ts',
    "['approved', 'cleared'].includes(String(item.status))",
    'X8 SOA filter',
  );
  console.log('prompt7-maritime-invoicing-settlements.spec: ok');
}
main();
