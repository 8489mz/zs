import {
  API_DB_CODE_FALLBACK_MESSAGES,
  API_FIELD_REQUIRED_MESSAGES,
  API_TECHNICAL_MESSAGE_PREFIXES,
  API_UNIQUE_CONSTRAINT_MESSAGES,
} from '@/lib/api-error-mapping';

type AnyRecord = Record<string, unknown>;

const MSG_REQUIRED_FIELD = '\u064a\u0648\u062c\u062f \u062d\u0642\u0644 \u0645\u0637\u0644\u0648\u0628 \u0644\u0645 \u064a\u062a\u0645 \u0625\u062f\u062e\u0627\u0644\u0647.';
const MSG_DUP_GENERIC = '\u0647\u0630\u0647 \u0627\u0644\u0628\u064a\u0627\u0646\u0627\u062a \u0645\u0633\u062a\u062e\u062f\u0645\u0629 \u0628\u0627\u0644\u0641\u0639\u0644.';
const MSG_FOREIGN_KEY = '\u0644\u0627 \u064a\u0645\u0643\u0646 \u062a\u0646\u0641\u064a\u0630 \u0627\u0644\u0639\u0645\u0644\u064a\u0629 \u0644\u0623\u0646 \u0647\u0646\u0627\u0643 \u0628\u064a\u0627\u0646\u0627\u062a \u0645\u0631\u062a\u0628\u0637\u0629 \u0628\u0647\u0627.';
const MSG_INVALID_FIELD = '\u0642\u064a\u0645\u0629 \u063a\u064a\u0631 \u0635\u062d\u064a\u062d\u0629 \u0641\u064a \u0623\u062d\u062f \u0627\u0644\u062d\u0642\u0648\u0644.';
const MSG_UNDEFINED_TABLE = '\u062c\u062f\u0648\u0644 \u0645\u0637\u0644\u0648\u0628 \u063a\u064a\u0631 \u0645\u0648\u062c\u0648\u062f. \u0631\u0627\u062c\u0639 \u062a\u062d\u062f\u064a\u062b\u0627\u062a \u0642\u0627\u0639\u062f\u0629 \u0627\u0644\u0628\u064a\u0627\u0646\u0627\u062a.';
const MSG_UNDEFINED_COLUMN = '\u064a\u0648\u062c\u062f \u0639\u062f\u0645 \u062a\u0648\u0627\u0641\u0642 \u0641\u064a \u0642\u0627\u0639\u062f\u0629 \u0627\u0644\u0628\u064a\u0627\u0646\u0627\u062a. \u0631\u0627\u062c\u0639 \u062a\u062d\u062f\u064a\u062b\u0627\u062a \u0627\u0644\u0646\u0638\u0627\u0645.';
const MSG_TEXT_TOO_LONG = '\u0627\u0644\u0646\u0635 \u0627\u0644\u0645\u062f\u062e\u0644 \u0623\u0637\u0648\u0644 \u0645\u0646 \u0627\u0644\u0645\u0633\u0645\u0648\u062d.';
const MSG_OPERATION_FAILED = '\u062a\u0639\u0630\u0631 \u062a\u0646\u0641\u064a\u0630 \u0627\u0644\u0639\u0645\u0644\u064a\u0629 \u0627\u0644\u0645\u0637\u0644\u0648\u0628\u0629.';

function isObject(value: unknown): value is AnyRecord {
  return Boolean(value) && typeof value === 'object';
}

function firstMessageInArray(values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const nested = firstMessageInArray(value);
      if (nested) return nested;
    }
    if (isObject(value)) {
      const nested = firstNonEmpty(
        value.message,
        (value.error as AnyRecord | undefined)?.message,
        (value.details as AnyRecord | undefined)?.message,
      );
      if (nested) return nested;
    }
  }
  return '';
}

function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const nested = firstMessageInArray(value);
      if (nested) return nested;
    }
  }
  return '';
}

function extractResponseData(error: unknown): AnyRecord | null {
  if (!isObject(error)) return null;
  const response = error.response;
  if (!isObject(response)) return null;
  const data = response.data;
  return isObject(data) ? data : null;
}

/* INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL: the specific
 * reason + code must surface from ANY nesting the global filter /
 * idempotency replay can produce (filter payload in ApiError
 * details, error.details, response.data, deeper), and a generic
 * message/code at an outer layer must never shadow the specific
 * pair inside (live bafc4d22 follow-up: box still generic). */
function collectErrorFields(error: unknown): { messages: string[]; codes: string[] } {
  const messages: string[] = [];
  const codes: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number) => {
    if (!isObject(value) || depth > 6 || seen.has(value)) return;
    seen.add(value);
    const message = firstNonEmpty(value.message);
    if (message) messages.push(message);
    const code = firstNonEmpty(value.code, value.errorCode);
    if (code) codes.push(code);
    visit(value.response, depth + 1);
    visit((value.response as AnyRecord | undefined)?.data, depth + 1);
    visit(value.error, depth + 1);
    visit(value.details, depth + 1);
    if (Array.isArray(value.errors)) {
      const fromErrors = firstMessageInArray(value.errors);
      if (fromErrors) messages.push(fromErrors);
    }
  };
  visit(error, 0);
  return { messages, codes };
}

function extractPreferredMessage(error: unknown): string {
  const { messages } = collectErrorFields(error);
  const specific = messages.find((message) => message !== MSG_OPERATION_FAILED);
  if (specific) return specific;
  if (messages.length) return messages[0];

  if (typeof error === 'string' && error.trim()) return error.trim();
  if (Array.isArray(error)) return firstMessageInArray(error);
  return '';
}

function extractErrorCode(error: unknown): string {
  const { codes } = collectErrorFields(error);
  const specific = codes.find((code) => !['HTTP_ERROR', 'UNKNOWN_ERROR'].includes(code.trim().toUpperCase()));
  return specific || codes[0] || '';
}

function extractColumnFromText(message: string): string {
  return (message.match(/column\s+"?([a-zA-Z0-9_]+)"?/i)?.[1] || '').toLowerCase();
}

function extractConstraintHint(error: unknown, message: string): string {
  const responseData = extractResponseData(error);
  const details = responseData?.details;
  const detailsObject = isObject(details) ? details : null;

  const fromPayload = firstNonEmpty(
    detailsObject?.constraint,
    (responseData?.error as AnyRecord | undefined)?.constraint,
    (responseData?.details as AnyRecord | undefined)?.source,
  );
  if (fromPayload) return fromPayload.toLowerCase();

  const fromMessage = message.match(/\(([^)]+)\)=\(([^)]*)\)/)?.[1];
  if (fromMessage) return fromMessage.toLowerCase();

  return message.toLowerCase();
}

function mapNotNullMessage(error: unknown, message: string): string {
  const responseData = extractResponseData(error);
  const detailsObject = isObject(responseData?.details) ? (responseData?.details as AnyRecord) : null;
  const field = firstNonEmpty(detailsObject?.column, extractColumnFromText(message)).toLowerCase();
  if (field && API_FIELD_REQUIRED_MESSAGES[field]) return API_FIELD_REQUIRED_MESSAGES[field];
  // INV-DB-ERROR-NAMES-FIELD: production sends no details.column, so
  // the server sentence is the only place the field is named.
  if (/[\u0600-\u06FF]/.test(message) && !isTechnicalMessage(message)) return message;
  return MSG_REQUIRED_FIELD;
}

function mapUniqueMessage(error: unknown, message: string): string {
  const hint = extractConstraintHint(error, message);
  const match = API_UNIQUE_CONSTRAINT_MESSAGES.find((entry) => entry.matcher.test(hint));
  return match?.message || MSG_DUP_GENERIC;
}

function isTechnicalMessage(message: string): boolean {
  const normalized = message.trim().toLowerCase();
  return (
    API_TECHNICAL_MESSAGE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    || normalized.includes('violates unique constraint')
    || normalized.includes('violates check constraint')
    || normalized.includes('invalid input syntax')
  );
}

const ARABIC_CODE_MESSAGES: Record<string, string> = {
  PRODUCT_NOT_FOUND: 'الصنف المطلوب غير موجود أو تم حذفه.',
  CUSTOMER_NOT_FOUND: 'العميل المحدد غير موجود أو غير مسجل.',
  SUPPLIER_NOT_FOUND: 'المورد المحدد غير موجود أو غير مسجل.',
  CATEGORY_NOT_FOUND: 'القسم المحدد غير موجود أو تم حذفه.',
  TARGET_CATEGORY_NOT_FOUND: 'القسم المراد النقل إليه غير موجود.',
  LOCATION_NOT_FOUND: 'المخزن المحدد غير موجود.',
  LOCATION_REQUIRED: 'يجب تحديد مخزن الاستلام عند إضافة رصيد افتتاحي.',
  LOCATION_BRANCH_MISMATCH: 'المخزن المحدد لا يتبع الفرع المختار.',
  PRODUCT_NAME_REQUIRED: 'اسم الصنف الأساسي مطلوب.',
  BARCODE_EXISTS: 'الباركود مستخدم بالفعل لصنف آخر.',
  SKU_EXISTS: 'رمز SKU مستخدم بالفعل لصنف آخر.',
  PRODUCT_EXISTS: 'اسم أو كود الصنف مستخدم بالفعل.',
  FASHION_GROUP_NOT_FOUND: 'مجموعة الموديل المحددة غير موجودة.',
  USER_NOT_FOUND: 'المستخدم غير موجود.',
  SHIFT_NOT_FOUND: 'الوردية غير موجودة.',
  CASHIER_SHIFT_NOT_FOUND: 'وردية الكاشير غير موجودة.',
  OPEN_SHIFT_REQUIRED: 'يجب فتح وردية كاشير أولاً للمتابعة.',
  SALE_ITEMS_REQUIRED: 'لا يمكن حفظ فاتورة بدون أصناف.',
  HELD_DRAFT_ITEMS_REQUIRED: 'لا يمكن تعليق مسودة بدون أصناف.',
  CUSTOMER_REQUIRED_FOR_CREDIT: 'البيع الآجل يتطلب تحديد عميل.',
  AMOUNT_INVALID: 'المبلغ يجب أن يكون أكبر من صفر.',
  INTERNAL_ERROR: 'حدث خطأ غير متوقع في الخادم.',
  VALIDATION_ERROR: 'البيانات المدخلة غير صحيحة.',
  FORBIDDEN: 'ليس لديك صلاحية لتنفيذ هذا الإجراء.',
  UNAUTHORIZED: 'غير مصرح لك بالوصول. يرجى تسجيل الدخول مجدداً.',
  SESSION_NOT_FOUND: 'انتهت الجلسة. يرجى إعادة تسجيل الدخول.',
  MANAGER_PIN_INVALID: 'رمز المدير (PIN) غير صحيح.',
  DRAWER_COUNTERPART_SAME_AS_CASH: 'لا يمكن تحويل النقدية إلى حساب الدرج نفسه؛ اختر حساب الخزنة الآمنة (1111) أو البنك.',
  DRAWER_COUNTERPART_REQUIRED: 'اختر الحساب المقابل للتحويل (الخزينة الآمنة أو البنك).',
  MANAGER_PASSWORD_INVALID: 'كلمة مرور المدير غير صحيحة.',
  SHIFT_ALREADY_OPEN: 'توجد وردية مفتوحة بالفعل لهذا المستخدم.',
  SHIFT_ALREADY_CLOSED: 'تم إغلاق هذه الوردية بالفعل.',
  SHIFT_CLOSED: 'لا يمكن تنفيذ العملية على وردية مغلقة.',
  DAMAGE_NOTE_REQUIRED: 'يجب كتابة سبب الإتلاف في خانة الملاحظات.',
  CUSTOMER_EXISTS: 'يوجد عميل مسجل بالفعل بنفس هذا الاسم.',
  SUPPLIER_EXISTS: 'يوجد مورد مسجل بالفعل بنفس هذا الاسم.',
  /* INV-SUPPLIER-ADVANCE-UI-WIRING: same 7 codes as the backend
   * error-translations map — the code is what the frontend resolves
   * from, so an advance failure shows a real message even when the
   * response message itself is the generic fallback. */
  SUPPLIER_NO_BALANCE: 'لا يوجد رصيد مستحق لهذا المورد — سجّل المبلغ كدفعة مقدمة بدلًا من سداد.',
  SUPPLIER_OVERPAYMENT: 'المبلغ أكبر من الرصيد المستحق للمورد — سدد المستحق فقط أو سجّل الزيادة كدفعة مقدمة.',
  SUPPLIER_ADVANCE_NOT_FOUND: 'الدفعة المقدمة غير موجودة.',
  SUPPLIER_ADVANCE_NOT_ADVANCE: 'هذا السند ليس دفعة مقدمة — لا يمكن تطبيقه على مستحقات.',
  SUPPLIER_ADVANCE_OVERAPPLY: 'المبلغ أكبر من المتبقي من الدفعة المقدمة.',
  SUPPLIER_ADVANCE_EXCEEDS_PAYABLE: 'المبلغ أكبر من الرصيد المستحق للمورد.',
  SUPPLIER_ADVANCE_PURCHASE_MISMATCH: 'الدفعة المقدمة تُطبق فقط على فاتورة شراء مفتوحة لنفس المورد.',
  /* INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL: same three
   * by-design return-refusal codes as the backend error-translations
   * map — a refused second return showed only the generic failure
   * box with no reason (live Round 10 A24). mapByCode also appends
   * the code itself for these three, so the toast/box names it. */
  RETURN_CASH_REFUND_AFTER_SETTLEMENT:
    'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب.',
  INVALID_TRIP: 'رحلة التوزيع المحددة مغلقة أو غير صالحة.',
  RETURN_LEGACY_RECONCILIATION_REQUIRED: 'مرتجع سابق يحتاج تسوية قبل إنشاء مرتجع جديد.',
  RETURN_QTY_EXCEEDED: 'الكمية المطلوب إرجاعها تتجاوز المتبقي من الفاتورة بعد المرتجعات السابقة.',
  RETURN_QTY_INVALID: 'كمية المرتجع يجب أن تكون أكبر من صفر.',
  /* INV-USER-GRANT-NAMES-PERMISSION: the grant-guard codes. The
   * star/role codes carry no dynamic detail, so they map statically.
   * GRANT_EXCEEDS_ACTOR_PERMISSIONS is mapped statically too, but
   * ONLY as the fallback: the carve-out below prefers the server
   * message whenever it names the blocking permission in Arabic, so
   * the specific reason is never replaced by this static text. */
  GRANT_EXCEEDS_ACTOR_PERMISSIONS: 'لا يمكنك منح صلاحية لا يملكها حسابك — أزل علامة الصح عن الصلاحية التي لا تملكها ثم أعد الحفظ.',
  GRANT_STAR_FORBIDDEN: 'لا يمكن منح صلاحية "الكل" إلا من حساب منصة المنشأة الرئيسية.',
  GRANT_ROLE_ABOVE_ACTOR: 'لا يمكنك منح دور أعلى من دور حسابك الحالي.',
  CATEGORY_EXISTS: 'يوجد قسم مسجل بالفعل بنفس هذا الاسم.',
  PRODUCT_HAS_STOCK: 'لا يمكن حذف الصنف لوجود رصيد مخزني حالي له.',
  PRODUCT_HAS_HISTORY: 'لا يمكن حذف الصنف لارتباطه بحركات وفواتير سابقة.',
  PRICE_CHANGE_FORBIDDEN: 'ليس لديك صلاحية لتعديل الأسعار.',
  DISCOUNT_CHANGE_FORBIDDEN: 'ليس لديك صلاحية لتطبيق الخصم.',
  OPENING_STOCK_ACCOUNT_MISSING: 'حسابات المخزون ورأس المال الافتتاحي غير مهيأة في شجرة الحسابات.',
  OPENING_STOCK_LEDGER_UNAVAILABLE: 'خدمة القيود المحاسبية غير متاحة لإثبات الرصيد الافتتاحي.',
};

const CODE_SURFACED_RETURN_REFUSALS = new Set([
  'RETURN_CASH_REFUND_AFTER_SETTLEMENT',
  'INVALID_TRIP',
  'RETURN_LEGACY_RECONCILIATION_REQUIRED',
]);

function mapByCode(errorCode: string, error: unknown, message: string): string {
  if (!errorCode) return '';

  const normalized = errorCode.trim().toUpperCase();
  if (normalized === '23502' || normalized === 'DB_NOT_NULL_VIOLATION') return mapNotNullMessage(error, message);
  if (normalized === '23505' || normalized.startsWith('DUPLICATE_') || normalized === 'DB_UNIQUE_VIOLATION') {
    const mapped = mapUniqueMessage(error, message);
    if (mapped === MSG_DUP_GENERIC && message && !isTechnicalMessage(message)) return message;
    return mapped;
  }
  if (normalized in API_DB_CODE_FALLBACK_MESSAGES) return API_DB_CODE_FALLBACK_MESSAGES[normalized];
  if (normalized in ARABIC_CODE_MESSAGES) {
    // INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL: surface the
    // code itself for the by-design return refusals, so the
    // toast/box names the refusal instead of a generic failure.
    if (CODE_SURFACED_RETURN_REFUSALS.has(normalized)) {
      return `${ARABIC_CODE_MESSAGES[normalized]} (${normalized})`;
    }
    return ARABIC_CODE_MESSAGES[normalized];
  }
  return '';
}

function mapByTechnicalMessage(error: unknown, message: string): string {
  const normalized = message.toLowerCase();
  if (normalized.startsWith('null value in column') || normalized.includes('violates not-null constraint')) {
    return mapNotNullMessage(error, message);
  }
  if (normalized.startsWith('duplicate key value') || normalized.includes('violates unique constraint')) {
    return mapUniqueMessage(error, message);
  }
  if (normalized.includes('violates foreign key constraint')) {
    return MSG_FOREIGN_KEY;
  }
  if (normalized.includes('violates check constraint')) {
    return MSG_INVALID_FIELD;
  }
  if (normalized.includes('relation') && normalized.includes('does not exist')) {
    return MSG_UNDEFINED_TABLE;
  }
  if (normalized.includes('column') && normalized.includes('does not exist')) {
    return MSG_UNDEFINED_COLUMN;
  }
  if (normalized.includes('value too long') || normalized.includes('too long for type')) {
    return MSG_TEXT_TOO_LONG;
  }
  if (normalized.includes('invalid input syntax')) {
    return MSG_INVALID_FIELD;
  }
  return MSG_OPERATION_FAILED;
}

function isEnglishMode(): boolean {
  if (typeof document !== 'undefined') {
    if (document.documentElement.lang?.startsWith('en')) return true;
    if (document.documentElement.dir === 'ltr') return true;
  }
  if (typeof window !== 'undefined') {
    const lng = window.localStorage.getItem('i18nextLng') || '';
    if (lng.startsWith('en')) return true;
  }
  return false;
}

const ENGLISH_CODE_MESSAGES: Record<string, string> = {
  PRODUCT_NOT_FOUND: 'Product not found.',
  CUSTOMER_NOT_FOUND: 'Customer not found.',
  SUPPLIER_NOT_FOUND: 'Supplier not found.',
  CATEGORY_NOT_FOUND: 'Category not found.',
  USER_NOT_FOUND: 'User not found.',
  SHIFT_NOT_FOUND: 'Shift not found.',
  CASHIER_SHIFT_NOT_FOUND: 'Cashier shift not found.',
  OPEN_SHIFT_REQUIRED: 'A cashier shift must be opened first.',
  SALE_ITEMS_REQUIRED: 'Cannot save an invoice with no items.',
  HELD_DRAFT_ITEMS_REQUIRED: 'Draft must include at least one item.',
  CUSTOMER_REQUIRED_FOR_CREDIT: 'Credit sale requires selecting a customer.',
  AMOUNT_INVALID: 'Amount must be greater than zero.',
  INTERNAL_ERROR: 'Internal server error occurred.',
  VALIDATION_ERROR: 'The submitted data is invalid.',
  FORBIDDEN: 'You are not allowed to perform this operation.',
  UNAUTHORIZED: 'You are unauthorized to access this resource.',
  SESSION_NOT_FOUND: 'Session not found.',
  MANAGER_PIN_INVALID: 'Invalid manager PIN.',
  MANAGER_PASSWORD_INVALID: 'Invalid manager password.',
  SHIFT_ALREADY_OPEN: 'A shift is already open for this user.',
  SHIFT_ALREADY_CLOSED: 'Shift is already closed.',
  SHIFT_CLOSED: 'Cannot perform operation on a closed shift.',
  DAMAGE_NOTE_REQUIRED: 'A reason must be entered in the notes field.',
  LOCATION_BRANCH_MISMATCH: 'Selected location does not belong to the specified branch.',
  CUSTOMER_EXISTS: 'A customer with this name already exists.',
  SUPPLIER_EXISTS: 'A supplier with this name already exists.',
  SUPPLIER_NO_BALANCE: 'This supplier has no outstanding balance — record the amount as an advance instead of a settlement.',
  SUPPLIER_OVERPAYMENT: 'The amount exceeds the supplier outstanding balance — settle only what is due, or record the excess as an advance.',
  SUPPLIER_ADVANCE_NOT_FOUND: 'Supplier advance not found.',
  SUPPLIER_ADVANCE_NOT_ADVANCE: 'This payment is not a supplier advance and cannot be applied to a payable.',
  SUPPLIER_ADVANCE_OVERAPPLY: 'The amount exceeds the remaining advance.',
  SUPPLIER_ADVANCE_EXCEEDS_PAYABLE: 'The amount exceeds the supplier payable balance.',
  SUPPLIER_ADVANCE_PURCHASE_MISMATCH: 'An advance can only be applied to an open purchase bill of the same supplier.',
  RETURN_CASH_REFUND_AFTER_SETTLEMENT:
    'A cash refund cannot be approved after trip settlement — the collected cash was delivered to the safe at settlement and is no longer in the rep custody.',
  INVALID_TRIP: 'The selected distribution trip is closed or invalid.',
  RETURN_LEGACY_RECONCILIATION_REQUIRED: 'A previous return needs reconciliation before a new return can be created.',
  RETURN_QTY_EXCEEDED: 'The return quantity exceeds the remaining quantity on the invoice after previous returns.',
  RETURN_QTY_INVALID: 'The return quantity must be greater than zero.',
  /* INV-USER-GRANT-NAMES-PERMISSION: the star/role codes carry no
   * dynamic detail, so they map statically. GRANT_EXCEEDS is
   * deliberately NOT mapped here: its server message names the
   * blocking permission in Arabic (with the English key), and the
   * carve-out below returns that specific message in both languages
   * instead of a static sentence. */
  GRANT_STAR_FORBIDDEN: 'The all-permissions grant can only be given from the platform tenant account.',
  GRANT_ROLE_ABOVE_ACTOR: 'You cannot grant a role above your own account role.',
  CATEGORY_EXISTS: 'A category with this name already exists.',
  PRODUCT_EXISTS: 'A product with this name or barcode already exists.',
  PRODUCT_HAS_STOCK: 'Cannot delete product because it has active stock.',
  PRODUCT_HAS_HISTORY: 'Cannot delete product because it has historical transactions.',
  PRICE_CHANGE_FORBIDDEN: 'Price modification requires price edit permissions.',
  DISCOUNT_CHANGE_FORBIDDEN: 'Discount modification requires discount permissions.',
  LOCATION_REQUIRED: 'A receiving warehouse must be selected when entering opening stock.',
  LOCATION_NOT_FOUND: 'Selected location not found.',
  PRODUCT_NAME_REQUIRED: 'Product name is required.',
  BARCODE_EXISTS: 'Barcode is already in use by another product.',
  SKU_EXISTS: 'SKU is already in use by another product.',
  TARGET_CATEGORY_NOT_FOUND: 'Target category not found.',
  FASHION_GROUP_NOT_FOUND: 'Fashion group no longer exists.',
  OPENING_STOCK_ACCOUNT_MISSING: 'Opening stock capital account is missing.',
  OPENING_STOCK_LEDGER_UNAVAILABLE: 'Opening stock ledger service is unavailable.',
};

const ARABIC_TO_ENGLISH_ERRORS: Record<string, string> = {
  'الصنف غير موجود': 'Product not found.',
  'العميل غير موجود': 'Customer not found.',
  'المورد غير موجود': 'Supplier not found.',
  'القسم غير موجود': 'Category not found.',
  'المستخدم غير موجود': 'User not found.',
  'الوردية غير موجودة': 'Shift not found.',
  'يجب فتح وردية كاشير أولاً': 'A cashier shift must be opened first.',
  'لا يمكن حفظ فاتورة بدون أصناف': 'Invoice must include at least one item.',
  'لا يمكن تعليق فاتورة بدون أصناف': 'Draft must include at least one item.',
  'البيع الآجل يتطلب تحديد عميل': 'Credit sale requires selecting a customer.',
  'المبلغ يجب أن يكون أكبر من صفر': 'Amount must be greater than zero.',
  'حدث خطأ داخلي في الخادم': 'Internal server error.',
  'البيانات المرسلة غير صحيحة': 'The submitted data is invalid.',
  'غير مصرح لك بالوصول': 'Unauthorized access.',
  'غير مسموح بتنفيذ هذه العملية': 'Operation not permitted.',
  'تعذر تنفيذ العملية المطلوبة': 'Unable to complete the requested operation.',
  'المخزون غير متاح لهذا الصنف': 'Stock is unavailable for this item.',
  'لا يمكن تعليق فاتورة فارغة': 'Cannot hold an empty invoice.',
  'تعذر حفظ الفاتورة المعلقة': 'Failed to save held invoice.',
  'تم تعليق الفاتورة الحالية ويمكن استرجاعها لاحقًا': 'Current invoice held successfully.',
  'يوجد حقل مطلوب لم يتم إدخاله': 'A required field is missing.',
  'الإضافات مطلوبة': 'Modifiers are required.',
  'هذه البيانات مستخدمة بالفعل': 'This record already exists.',
  'لا يمكن تنفيذ العملية لأن هناك بيانات مرتبطة بها': 'Cannot execute operation because related records exist.',
  'قيمة غير صحيحة في أحد الحقول': 'Invalid value in one of the fields.',
  'جدول مطلوب غير موجود. راجع تحديثات قاعدة البيانات': 'Required table not found.',
  'يوجد عدم توافق في قاعدة البيانات. راجع تحديثات النظام': 'Database schema mismatch.',
  'النص المدخل أطول من المسموح': 'Entered text exceeds allowed length.',
};

export function getFriendlyApiErrorMessage(error: unknown, fallback?: string): string {
  const isEn = isEnglishMode();
  const defaultFallback = isEn ? 'Unable to complete the requested operation.' : MSG_OPERATION_FAILED;
  const effectiveFallback = fallback || defaultFallback;

  if (!error) return effectiveFallback;

  const message = extractPreferredMessage(error);
  const code = extractErrorCode(error);

  if (isEn) {
    if (code && ENGLISH_CODE_MESSAGES[code.toUpperCase()]) {
      const normalizedCode = code.toUpperCase();
      return CODE_SURFACED_RETURN_REFUSALS.has(normalizedCode)
        ? `${ENGLISH_CODE_MESSAGES[normalizedCode]} (${normalizedCode})`
        : ENGLISH_CODE_MESSAGES[normalizedCode];
    }
    const trimmed = (message || '').trim().replace(/[.،]+$/, '');
    if (trimmed && ARABIC_TO_ENGLISH_ERRORS[trimmed]) {
      return ARABIC_TO_ENGLISH_ERRORS[trimmed];
    }
  }

  // INV-IMPORT-CONTAINER-DEPOSIT (I3-D8): a VALIDATION_ERROR carries a
  // field-specific backend message ("الحقل X غير مسموح إرساله."). The
  // code map below would replace it with the generic "البيانات المدخلة
  // غير صحيحة.", hiding which field failed. Prefer the specific
  // message for this code only; every other code keeps its mapped
  // text, and the generic backend fallback still maps to generic.
  if (code && code.trim().toUpperCase() === 'VALIDATION_ERROR') {
    const trimmed = (message || '').trim().replace(/[.،]+$/, '');
    if (trimmed && trimmed !== 'البيانات المدخلة غير صحيحة' && trimmed !== 'البيانات المرسلة غير صحيحة') {
      return message;
    }
  }

  // INV-USER-GRANT-NAMES-PERMISSION: the server message for this code
  // names the blocking permission in plain Arabic ("لا يمكنك منح
  // صلاحية «النسخ الاحتياطي والاسترداد» (canManageBackups) ...").
  // The static code map below would replace it with a sentence that
  // does not say WHICH permission blocks the save — exactly the
  // generic-message failure this package fixes. Prefer the specific
  // server message whenever it is Arabic and differs from the static
  // mapping; the static mapping stays as the fallback for servers
  // that send no specific message.
  if (code && code.trim().toUpperCase() === 'GRANT_EXCEEDS_ACTOR_PERMISSIONS') {
    const trimmed = (message || '').trim();
    const staticText = ARABIC_CODE_MESSAGES.GRANT_EXCEEDS_ACTOR_PERMISSIONS;
    if (trimmed && /[\u0600-\u06FF]/.test(trimmed) && trimmed !== staticText) {
      return message;
    }
  }

  // INV-LOGIN-FAILURE-REASON-VISIBLE: UNAUTHORIZED/FORBIDDEN are
  // not specific codes — the backend error mapper stamps them on
  // every codeless 401/403 by status alone. The static map below
  // therefore replaced the specific Arabic reason the server sent
  // (wrong password, account locked for N minutes, tenant
  // suspended, another rep's trip) with the generic sentence, and
  // a client who could not log in on a second computer saw only
  // "غير مصرح لك بالوصول" with no diagnosable cause. Prefer the
  // specific server message whenever it is Arabic, non-technical
  // and differs from the generic sentences; the generic mapping
  // stays as the fallback when the server sent nothing more.
  if (code && ['UNAUTHORIZED', 'FORBIDDEN'].includes(code.trim().toUpperCase())) {
    const trimmed = (message || '').trim();
    const genericSentences = [
      ARABIC_CODE_MESSAGES.UNAUTHORIZED,
      ARABIC_CODE_MESSAGES.FORBIDDEN,
      'غير مصرح لك بالوصول.',
      'غير مسموح بتنفيذ هذه العملية.',
    ];
    if (
      trimmed &&
      /[\u0600-\u06FF]/.test(trimmed) &&
      !isTechnicalMessage(trimmed) &&
      !genericSentences.includes(trimmed)
    ) {
      return message;
    }
  }

  const fromCode = mapByCode(code, error, message);
  if (fromCode) return fromCode;

  if (message) {
    if (isTechnicalMessage(message)) {
      return mapByTechnicalMessage(error, message);
    }
    return message;
  }

  return effectiveFallback;
}