import assert from 'node:assert/strict';
import { HttpStatus } from '@nestjs/common';
import { AppError } from '../../src/common/errors/app-error';
import { mapToHttpException } from '../../src/common/mappers/error.mapper';

function run(): void {
  const mapped = mapToHttpException(new AppError('Supplier has outstanding balance', 'SUPPLIER_HAS_BALANCE', 400));
  assert.equal(mapped.getStatus(), 400);
  assert.deepEqual(mapped.getResponse(), {
    message: 'لا يمكن حذف المورد لأن عليه رصيدًا قائمًا.',
    code: 'SUPPLIER_HAS_BALANCE',
    details: null,
  });

  const fallback = mapToHttpException(new Error('x'));
  assert.equal(fallback.getStatus(), HttpStatus.INTERNAL_SERVER_ERROR);

  const notNull = mapToHttpException({
    code: '23502',
    column: 'national_id',
    message: 'null value in column "national_id" violates not-null constraint',
  });
  assert.equal(notNull.getStatus(), 400);
  assert.deepEqual(notNull.getResponse(), {
    message: '\u0627\u0644\u0631\u0642\u0645 \u0627\u0644\u0642\u0648\u0645\u064a \u0645\u0637\u0644\u0648\u0628.',
    code: 'DB_NOT_NULL_VIOLATION',
    details: { column: 'national_id' },
  });

  // INV-REST-KIOSK-OWN-CATALOG-TRUTH (T14-B): a 23502 on the
  // sale_items.modifiers column names the field end to end — the
  // kiosk trial showed only the generic "required field" fallback
  // because `modifiers` was missing from the named map, which masked
  // a database error as a missing form field.
  const notNullModifiers = mapToHttpException({
    code: '23502',
    column: 'modifiers',
    message: 'null value in column "modifiers" of relation "sale_items" violates not-null constraint',
  });
  assert.equal(notNullModifiers.getStatus(), 400);
  assert.deepEqual(notNullModifiers.getResponse(), {
    message: '\u0627\u0644\u0625\u0636\u0627\u0641\u0627\u062a \u0645\u0637\u0644\u0648\u0628\u0629.',
    code: 'DB_NOT_NULL_VIOLATION',
    details: { column: 'modifiers' },
  });

  const duplicate = mapToHttpException({
    code: '23505',
    constraint: 'hr_employees_employee_no_key',
    detail: 'Key (employee_no)=(001) already exists.',
    message: 'duplicate key value violates unique constraint "hr_employees_employee_no_key"',
  });
  assert.equal(duplicate.getStatus(), 409);
  assert.deepEqual(duplicate.getResponse(), {
    message:
      '\u0631\u0642\u0645 \u0627\u0644\u0645\u0648\u0638\u0641 \u0645\u0633\u062a\u062e\u062f\u0645 \u0628\u0627\u0644\u0641\u0639\u0644.',
    code: 'DUPLICATE_EMPLOYEE_NO',
    details: { constraint: 'hr_employees_employee_no_key', source: 'hr_employees_employee_no_key' },
  });

  const fk = mapToHttpException({
    code: '23503',
    message: 'insert or update on table "sales" violates foreign key constraint',
  });
  assert.equal(fk.getStatus(), 409);
  assert.deepEqual(fk.getResponse(), {
    message:
      '\u0644\u0627 \u064a\u0645\u0643\u0646 \u062a\u0646\u0641\u064a\u0630 \u0627\u0644\u0639\u0645\u0644\u064a\u0629 \u0644\u0623\u0646 \u0647\u0646\u0627\u0643 \u0628\u064a\u0627\u0646\u0627\u062a \u0645\u0631\u062a\u0628\u0637\u0629 \u0628\u0647\u0627.',
    code: 'DB_FOREIGN_KEY_VIOLATION',
    details: null,
  });
  const check = mapToHttpException({
    code: '23514',
    constraint: 'stock_transfers_location_diff',
    message: 'new row for relation "stock_transfers" violates check constraint "stock_transfers_location_diff"',
  });
  assert.equal(check.getStatus(), 400);
  assert.deepEqual(check.getResponse(), {
    message:
      'قيمة غير صحيحة في الحقل المرتبط بالقيد (stock_transfers_location_diff). راجع القيمة المدخلة ثم أعد المحاولة.',
    code: 'DB_CHECK_VIOLATION',
    details: { constraint: 'stock_transfers_location_diff' },
  });

  const invalidText = mapToHttpException({
    code: '22P02',
    message: 'invalid input syntax for type numeric: "NaN"',
  });
  assert.equal(invalidText.getStatus(), 400);
  assert.deepEqual(invalidText.getResponse(), {
    message: 'قيمة غير صحيحة في أحد الحقول.',
    code: 'DB_INVALID_TEXT_REPRESENTATION',
    details: { message: 'invalid input syntax for type numeric: "NaN"' },
  });

  // INV-DB-ERROR-NAMES-FIELD: a known column is named in the sentence.
  const messageOf = (error: Record<string, unknown>) =>
    (mapToHttpException(error).getResponse() as { message: string }).message;
  assert.equal(
    messageOf({ code: '22P02', column: 'account_id', message: 'invalid input syntax for type integer: "acme:main"' }),
    'قيمة غير صحيحة في حقل «معرّف حساب المنشأة» (account_id). راجع القيمة ثم أعد المحاولة.',
  );
  assert.equal(
    messageOf({
      code: '23514',
      table: 'sale_items',
      constraint: 'sale_items_qty_check',
      message: 'violates check constraint',
    }),
    'قيمة غير صحيحة في حقل «الكمية» (qty) — القيد (sale_items_qty_check). راجع القيمة ثم أعد المحاولة.',
  );
  assert.equal(
    messageOf({ code: '23502', column: 'delivery_gps_lat', message: 'null value violates not-null constraint' }),
    'حقل مطلوب لم يتم إدخاله: «خط العرض (الموقع)» (delivery_gps_lat).',
  );
}

run();
process.stdout.write('error.mapper.spec.ts passed\n');
