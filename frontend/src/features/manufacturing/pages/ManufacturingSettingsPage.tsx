import { useTranslation } from 'react-i18next';
import { useState, useEffect } from 'react';
import { Button } from '@/shared/ui/button';
import { SearchableCombobox } from '@/shared/ui/searchable-combobox';
import { FormSection } from '@/shared/components/form-section';

import { getErrorMessage } from '@/lib/errors';
import { settingsApi } from '@/shared/api/settings.api';
import {
  DEFAULT_PRODUCTION_LOCATION_KEY,
  loadDefaultProductionLocation,
  loadProductionLocations,
  type LocationOption,
} from '@/features/manufacturing/lib/production-location';
import { ManufacturingLayout } from '@/features/manufacturing/components/ManufacturingLayout';

import { systemAlert } from '@/shared/components/system-alert';

export default function ManufacturingSettingsPage() {
  const { t } = useTranslation();
  const [locations, setLocations] = useState<LocationOption[]>([]);
  
  const [locationQuery, setLocationQuery] = useState('');
  const [selectedLocation, setSelectedLocation] = useState<LocationOption | null>(null);
  
  const [isSaving, setIsSaving] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    loadProductionLocations()
      .then(async (options) => {
        setLocations(options);
        const saved = await loadDefaultProductionLocation(options);
        if (saved) {
          setSelectedLocation(saved);
          setLocationQuery(saved.name);
        }
        setIsLoaded(true);
      })
      .catch((error: unknown) => {
        systemAlert(getErrorMessage(error, 'تعذر تحميل إعدادات التصنيع'));
      });
  }, []);

  const handleSave = async () => {
    setIsSaving(true);
    try {
      await settingsApi.update({ [DEFAULT_PRODUCTION_LOCATION_KEY]: selectedLocation?.id || '' });
      systemAlert('تم حفظ الإعدادات بنجاح');
    } catch (error) {
      systemAlert(getErrorMessage(error, 'تعذر حفظ الإعدادات'));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <ManufacturingLayout
      breadcrumbs={[
        { label: t('manufacturing.manufacturing_settings_page.s0', "التصنيع"), to: '/manufacturing/work-orders' },
        { label: t('manufacturing.manufacturing_settings_page.s1', "الإعدادات") }
      ]}
      title={t('manufacturing.manufacturing_settings_page.s2', "إعدادات التصنيع")}
    >
        <FormSection title={t('manufacturing.manufacturing_settings_page.s3', "المخازن الافتراضية للتصنيع")} description={t('manufacturing.manufacturing_settings_page.s4', "اختر المخزن الافتراضي الذي ستتم عليه عمليات التصنيع وصرف المواد الخام بشكل آلي ما لم يتم تحديد مخزن آخر في أمر الإنتاج.")}>
          <div style={{ maxWidth: '400px', marginBottom: '24px' }}>
            <SearchableCombobox
              label={t('manufacturing.manufacturing_settings_page.s5', "المخزن الافتراضي لصالة الإنتاج")}
              placeholder={t('manufacturing.manufacturing_settings_page.s6', "اختر المخزن الافتراضي...")}
              value={locationQuery}
              onChange={setLocationQuery}
              options={locations}
              search={(opt, q) => opt.name.toLowerCase().includes(q.toLowerCase())}
              getLabel={(o) => o.name}
              onSelect={(o) => { setSelectedLocation(o); setLocationQuery(o.name); }}
              createLabel={(q) => `إضافة ${q}`}
            />
          </div>

          <Button type="button" variant="primary" onClick={handleSave} disabled={isSaving || !isLoaded}>
             {isSaving ? t('manufacturing.manufacturing_settings_page.s7', "جاري الحفظ...") : t('manufacturing.manufacturing_settings_page.s8', "حفظ الإعدادات")}
          </Button>
        </FormSection>
    </ManufacturingLayout>
  );
}
