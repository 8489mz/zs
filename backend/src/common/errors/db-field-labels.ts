/** Arabic names of database columns shown in a refused-write message. */
const DB_FIELD_LABELS: Record<string, string> = {
  account_id: 'معرّف حساب المنشأة',
  tenant_id: 'معرّف المنشأة',
  customer_id: 'العميل',
  supplier_id: 'المورد',
  product_id: 'الصنف',
  branch_id: 'الفرع',
  location_id: 'المخزن',
  trip_id: 'رحلة التوزيع',
  van_trip_id: 'رحلة التوزيع',
  rep_id: 'المندوب',
  delivery_rep_id: 'المندوب',
  sale_id: 'الفاتورة',
  created_by: 'المستخدم',
  name: 'الاسم',
  phone: 'رقم الهاتف',
  address: 'العنوان',
  qty: 'الكمية',
  quantity: 'الكمية',
  unit_price: 'سعر الوحدة',
  line_total: 'إجمالي السطر',
  line_discount: 'خصم السطر',
  discount: 'الخصم',
  total: 'إجمالي الفاتورة',
  amount: 'المبلغ',
  paid_amount: 'المبلغ المدفوع',
  debit: 'المدين',
  credit: 'الدائن',
  payment_type: 'طريقة الدفع',
  payment_channel: 'قناة الدفع',
  partner_type: 'نوع الطرف',
  location_type: 'نوع المخزن',
  visit_type: 'نوع الزيارة',
  negative_reason: 'سبب عدم البيع',
  latitude: 'خط العرض (الموقع)',
  longitude: 'خط الطول (الموقع)',
  check_in_lat: 'خط العرض (الموقع)',
  check_in_lng: 'خط الطول (الموقع)',
  delivery_gps_lat: 'خط العرض (الموقع)',
  delivery_gps_lng: 'خط الطول (الموقع)',
};

const COLUMNS_LONGEST_FIRST = Object.keys(DB_FIELD_LABELS).sort((a, b) => b.length - a.length);

/** «الكمية» (qty) — or the bare column when it has no Arabic name. */
export function describeDbField(column: string): string {
  const label = DB_FIELD_LABELS[column];
  return label ? `«${label}» (${column})` : `(${column})`;
}

/**
 * Column a CHECK constraint guards, read from its name after removing
 * the table prefix. Only known columns count: a guess would name the
 * wrong field.
 */
export function columnFromConstraint(constraint: string, table: string): string {
  const name = constraint.toLowerCase();
  const at = table ? name.indexOf(table.toLowerCase()) : -1;
  const rest = `_${at >= 0 ? name.slice(at + table.length) : name}_`;
  return COLUMNS_LONGEST_FIRST.find((column) => rest.includes(`_${column}_`)) ?? '';
}
