import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);

function main(): void {
  has(
    '../../src/modules/contracting/services/contracting-posting.service.ts',
    'لا يمكن ترحيل مستخلص غير معتمد',
    'X1 no auto-approve',
  );
  has(
    '../../src/modules/contracting/services/contracting-ipc-invoices.service.ts',
    ".where('status', 'not in', ['draft', 'cancelled', 'rejected'])",
    'X3 aggregates',
  );
  has(
    '../../src/modules/contracting/services/contracting-ipc-invoices.service.ts',
    'بند المقايسة لا يتبع هذا المشروع',
    'X3 BOQ dependency',
  );
  has('../../src/modules/contracting/services/contracting-ipc-invoices.service.ts', 'requestKey', 'X3 idempotency');
  has('../../src/modules/contracting/services/contracting-ipc-invoices.service.ts', '.forUpdate()', 'X2 lock');
  has(
    '../../src/modules/contracting/services/contracting-money-operations.service.ts',
    'يتجاوز الرصيد المحتجز فعلياً',
    'X4 retention cap',
  );
  has(
    '../../src/modules/contracting/services/contracting-money-operations.service.ts',
    'contracting_retention_release',
    'X4 journal',
  );
  has(
    '../../src/modules/contracting/services/contracting-posting.service.ts',
    'contracting_payment_holds',
    'X4 holds checked',
  );
  has(
    '../../src/modules/contracting/services/contracting-guarantees.service.ts',
    'لا يمكن تمديد خطاب ضمان بحالة',
    'X5 no reactivate',
  );
  has(
    '../../src/modules/contracting/services/contracting-guarantees.service.ts',
    'contracting_guarantee_confiscation',
    'X5 confiscation journal',
  );
  console.log('prompt7-contracting-extracts.spec: ok');
}
main();
