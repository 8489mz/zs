import { describe, expect, it } from 'vitest';
import vanCustomerTemplate from './van-customer-template.json';
import { customerImportFieldMappings } from './customer-import-field-mappings';
import { normalizeImportRows } from '@/shared/components/import-workbench.utils';

/**
 * Template round-trip (owner rule): the «جملة وتوزيع (فان)» sheet we
 * hand out must import back — every header resolves through the
 * import field mappings (no orphan column), the single visit-days
 * column replaces the duplicated pair, and the example rows carry
 * the multi-rep + per-rep-days formats through row normalization
 * untouched. The backend spec drives the same template definition
 * through the real import service.
 */
const t = (_key: string, fallback: string) => fallback;

describe('van customer template round-trip', () => {
  const mappings = customerImportFieldMappings(t);
  const aliasToKey = new Map<string, string>();
  for (const mapping of mappings) {
    for (const alias of mapping.aliases || []) aliasToKey.set(alias, mapping.key);
    aliasToKey.set(mapping.label, mapping.key);
  }

  it('every template header maps to a known import field', () => {
    for (const header of vanCustomerTemplate.headers) {
      expect(aliasToKey.has(header), `orphan template column: ${header}`).toBe(true);
    }
  });

  it('carries one visit-days column and basics before rare optionals', () => {
    expect(vanCustomerTemplate.headers).not.toContain('يوم الزيارة الأسبوعي');
    expect(vanCustomerTemplate.headers.filter((header) => header === 'أيام الزيارة')).toHaveLength(1);
    const order = vanCustomerTemplate.headers;
    expect(order.indexOf('اسم العميل / المحل (إجباري)')).toBe(0);
    expect(order.indexOf('المندوبون المسؤولون')).toBeLessThan(order.indexOf('الرقم الضريبي'));
    expect(order.indexOf('اسم صاحب المحل')).toBeLessThan(order.indexOf('اسم المنشأة / الشركة'));
  });

  it('example rows survive import row normalization with formats intact', () => {
    const resolvedHeaderByFieldKey: Record<string, string> = {};
    for (const header of vanCustomerTemplate.headers) {
      resolvedHeaderByFieldKey[aliasToKey.get(header) as string] = header;
    }
    const rawRows = vanCustomerTemplate.rows.map((row) =>
      Object.fromEntries(vanCustomerTemplate.headers.map((header, index) => [header, String(row[index] ?? '')])),
    );
    const normalized = normalizeImportRows(rawRows, mappings, resolvedHeaderByFieldKey);
    expect(normalized).toHaveLength(2);
    expect(normalized[0].name).toBe('سوبرماركت الأمل');
    expect(normalized[0].assignedRepName).toBe('أحمد محمود، محمد علي');
    expect(normalized[0].visitDays).toBe('أحمد محمود: الإثنين، الخميس | محمد علي: الثلاثاء');
    expect(normalized[0].ownerName).toBe('الحاج محمود الأمل');
    expect(normalized[0].phone2).toBe('01098765432');
    expect(normalized[1].assignedRepName).toBe('محمد علي');
    expect(normalized[1].visitDays).toBe('الأحد، الأربعاء');
    // No template column is dropped on the way to the backend.
    for (const header of vanCustomerTemplate.headers) {
      const key = aliasToKey.get(header) as string;
      expect(normalized[0]).toHaveProperty(key);
    }
  });

  it('legacy sheet headers still resolve (old visit-day + old rep column)', () => {
    expect(aliasToKey.get('يوم الزيارة الأسبوعي')).toBe('visitDay');
    expect(aliasToKey.get('أيام الزيارة (إن تعددت)')).toBe('visitDays');
    expect(aliasToKey.get('المندوب المسؤول / المخصص')).toBe('assignedRepName');
  });
});
