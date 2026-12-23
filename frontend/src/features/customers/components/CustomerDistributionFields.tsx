import { useTranslation } from 'react-i18next';
import type { UseFormReturn } from 'react-hook-form';
import { Field } from '@/shared/ui/field';
import type { CustomerFormInput, CustomerFormOutput } from '@/features/customers/schemas/customer.schema';

/**
 * Distribution shop fields of the customer editor (code, route,
 * district, location, shop owner name, second mobile). Extracted
 * from CustomerEditorCard, which sits at the file-size cap; the
 * owner/second-mobile values live in metadata.owner_name /
 * metadata.phone2, the same keys the van import sheet writes and
 * the rep route read returns.
 */
export function CustomerDistributionFields({
  form,
  disabled,
}: {
  form: UseFormReturn<CustomerFormInput, undefined, CustomerFormOutput>;
  disabled: boolean;
}) {
  const { t: __t } = useTranslation();
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' }}>
      <Field label={__t('customers.customer_editor_card.s9', "كود المحل / المنفذ الفريد")} hint={__t('customers.customer_editor_card.s10', "رمز تعريفي في أجهزة المناديب")}>
        <input
          {...form.register('metadata.customer_code')}
          disabled={disabled}
          placeholder={__t('customers.customer_editor_card.s11', "مثال: C-1042 أو CUST-01")}
          style={{ height: '36px', fontSize: '12.5px', fontFamily: 'monospace' }}
        />
      </Field>
    
      <Field label={__t('customers.customer_editor_card.s12', "خط السير الرئيسي")} hint={__t('customers.customer_editor_card.s13', "الخط الجغرافي التابع له المحل")}>
        <input
          {...form.register('metadata.route')}
          disabled={disabled}
          placeholder={__t('customers.customer_editor_card.s14', "مثال: خط الضواحي، خط السوق")}
          list="customer-editor-known-routes"
          style={{ height: '36px', fontSize: '12.5px' }}
        />
        <datalist id="customer-editor-known-routes">
          {(() => {
            try {
              const list: string[] = JSON.parse(localStorage.getItem('zs_van_saved_routes') || '[]');
              return list.map((r) => <option key={r} value={r} />);
            } catch {
              return null;
            }
          })()}
        </datalist>
      </Field>
    
      <Field label={__t('customers.customer_editor_card.s15', "الحي / المربع السكني (District)")} hint={__t('customers.customer_editor_card.s16', "لتجميع المحلات القريبة")}>
        <input
          {...form.register('metadata.district')}
          disabled={disabled}
          placeholder={__t('customers.customer_editor_card.s17', "مثال: حي الزهور، شارع بورسعيد")}
          list="customer-editor-known-districts"
          style={{ height: '36px', fontSize: '12.5px' }}
        />
        <datalist id="customer-editor-known-districts">
          {(() => {
            try {
              const list: string[] = JSON.parse(localStorage.getItem('zs_van_saved_districts') || '[]');
              return list.map((d) => <option key={d} value={d} />);
            } catch {
              return null;
            }
          })()}
        </datalist>
      </Field>
    
      <Field label={__t('customers.customer_editor_card.s18', "رابط الموقع (Google Maps)")} hint={__t('customers.customer_editor_card.s19', "رابط موقع المحل على الخريطة")}>
        <input
          {...form.register('metadata.location_url')}
          disabled={disabled}
          placeholder="https://maps.google.com/?q=..."
          style={{ height: '36px', fontSize: '12px' }}
        />
      </Field>
      <Field label="اسم صاحب المحل" hint="يظهر للمندوب في بيانات المحل">
        <input
          {...form.register('metadata.owner_name')}
          disabled={disabled}
          placeholder="مثال: الحاج محمود"
          style={{ height: '36px', fontSize: '12.5px' }}
        />
      </Field>
    
      <Field label="رقم موبايل تاني" hint="رقم إضافي للتواصل مع المحل">
        <input
          {...form.register('metadata.phone2')}
          disabled={disabled}
          placeholder="01xxxxxxxxx"
          dir="ltr"
          style={{ height: '36px', fontSize: '12.5px' }}
        />
      </Field>
    </div>
  );
}
