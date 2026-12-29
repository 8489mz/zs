import { useTranslation } from 'react-i18next';
import { Controller, type UseFormReturn } from 'react-hook-form';
import { Field } from '@/shared/ui/field';
import type { DeliveryRep } from '@/shared/api/delivery-reps.api';
import type { CustomerFormInput, CustomerFormOutput } from '@/features/customers/schemas/customer.schema';
import { CustomerDistributionFields } from './CustomerDistributionFields';
import { CustomerVisitDaysPicker } from './CustomerVisitDaysPicker';
import {
  CalendarIcon,
  CheckCircleIcon,
  SlidersIcon,
  UsersIcon,
} from '@/shared/components/icons/AppIcons';

export interface CustomerRepScheduleItem {
  repId: number;
  repName: string;
  days: string[];
}

interface CustomerDistributionScheduleTabProps {
  visible: boolean;
  form: UseFormReturn<CustomerFormInput, undefined, CustomerFormOutput>;
  disabled: boolean;
  allReps: DeliveryRep[];
  selectedRepIds: number[];
  useRepSpecificSchedules: boolean;
  repSchedulesState: CustomerRepScheduleItem[];
  onToggleRep: (repId: number) => void;
  onSetUseRepSpecificSchedules: (value: boolean) => void;
  onInitRepSpecificSchedules: () => void;
  onRepDaysChange: (repId: number, days: string[]) => void;
}

export function CustomerDistributionScheduleTab({
  visible,
  form,
  disabled,
  allReps,
  selectedRepIds,
  useRepSpecificSchedules,
  repSchedulesState,
  onToggleRep,
  onSetUseRepSpecificSchedules,
  onInitRepSpecificSchedules,
  onRepDaysChange,
}: CustomerDistributionScheduleTabProps) {
  const { t: __t } = useTranslation();

  return (
    <div
      className="supplier-modal-section-card"
      style={{
        display: visible ? 'flex' : 'none',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
        <span style={{ width: '3px', height: '13px', backgroundColor: '#170e5e', borderRadius: '2px', display: 'inline-block' }} />
        <strong style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>
          {__t('customers.customer_editor_card.s8', "بيانات التوزيع الميداني وخط السير وتعيين المناديب")}
        </strong>
      </div>

      <CustomerDistributionFields form={form} disabled={disabled} />

      <div
        style={{
          padding: '10px 12px',
          backgroundColor: '#f8fafc',
          border: '1px solid #e2e8f0',
          borderRadius: '10px',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <UsersIcon size={14} color="#170e5e" />
            <label style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a', margin: 0 }}>
              {__t('customers.customer_editor_card.s20', "المناديب المسؤولون عن هذا المحل (تخصيص متعدد)")}
            </label>
          </div>
          <span style={{ fontSize: '11px', color: '#64748b' }}>
            {selectedRepIds.length === 0
              ? __t('customers.customer_editor_card.s21', "مشترك (يظهر لأي مندوب في الخط العام)")
              : `تم تخصيص ${selectedRepIds.length} مناديب لهذا المحل`}
          </span>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          {allReps.length === 0 ? (
            <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>
              {__t('customers.customer_editor_card.s22', "لا يوجد مناديب مسجلين بالنظام حالياً.")}
            </span>
          ) : (
            allReps.map((rep) => {
              const isSelected = selectedRepIds.includes(rep.id);
              return (
                <button
                  key={rep.id}
                  type="button"
                  onClick={() => onToggleRep(rep.id)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    padding: '5px 10px',
                    borderRadius: '8px',
                    border: '1px solid ' + (isSelected ? '#170e5e' : '#cbd5e1'),
                    backgroundColor: isSelected ? '#170e5e' : '#ffffff',
                    color: isSelected ? '#ffffff' : '#1e293b',
                    fontSize: '11.5px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    transition: 'none',
                  }}
                >
                  {isSelected && <CheckCircleIcon size={13} color="#ffffff" />}
                  <span>{rep.name}</span>
                  {rep.vehicle_plate && (
                    <span style={{ fontSize: '10px', color: isSelected ? '#c7d2fe' : '#64748b', fontFamily: 'monospace' }}>
                      ({rep.vehicle_plate})
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        {selectedRepIds.length > 1 && (
          <div
            style={{
              marginTop: '4px',
              paddingTop: '8px',
              borderTop: '1px dashed #cbd5e1',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <SlidersIcon size={13} color="#170e5e" />
              <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#170e5e' }}>
                {__t('customers.customer_editor_card.s23', "تخصيص جدول زيارات مستقل لكل مندوب")}
              </span>
            </div>

            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                onClick={() => onSetUseRepSpecificSchedules(false)}
                style={{
                  padding: '3px 9px',
                  borderRadius: '6px',
                  border: '1px solid ' + (!useRepSpecificSchedules ? '#170e5e' : '#cbd5e1'),
                  backgroundColor: !useRepSpecificSchedules ? '#e0e7ff' : '#ffffff',
                  color: !useRepSpecificSchedules ? '#170e5e' : '#475569',
                  fontSize: '11px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {__t('customers.customer_editor_card.s25', "جدول موحد للجميع")}
              </button>
              <button
                type="button"
                onClick={onInitRepSpecificSchedules}
                style={{
                  padding: '3px 9px',
                  borderRadius: '6px',
                  border: '1px solid ' + (useRepSpecificSchedules ? '#170e5e' : '#cbd5e1'),
                  backgroundColor: useRepSpecificSchedules ? '#170e5e' : '#ffffff',
                  color: useRepSpecificSchedules ? '#ffffff' : '#475569',
                  fontSize: '11px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {__t('customers.customer_editor_card.s26', "تخصيص أيام لكل مندوب")}
              </button>
            </div>
          </div>
        )}
      </div>

      <div>
        {useRepSpecificSchedules && selectedRepIds.length > 1 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <CalendarIcon size={14} color="#170e5e" />
              <span style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a' }}>
                {__t('customers.customer_editor_card.s27', "أيام الزيارة الأسبوعية المحددة لكل مندوب:")}
              </span>
            </div>
            {selectedRepIds.map((rId) => {
              const repObj = allReps.find((r) => r.id === rId);
              const schedule = repSchedulesState.find((s) => s.repId === rId);
              const assignedDays = schedule?.days || [];
              return (
                <div
                  key={rId}
                  style={{
                    backgroundColor: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: '10px',
                    padding: '8px 10px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: '12px', fontWeight: 800, color: '#170e5e' }}>
                      {__t('customers.customer_editor_card.s28', "المندوب:")} {repObj?.name || `مندوب #${rId}`}
                      {repObj?.vehicle_plate ? ` (${repObj.vehicle_plate})` : ''}
                    </span>
                    <span style={{ fontSize: '11px', color: '#64748b' }}>
                      {assignedDays.length === 0
                        ? __t('customers.customer_editor_card.s29', "متاح للمندوب يومياً طوال الأسبوع")
                        : `محدد للمندوب في: ${assignedDays.join(__t('customers.customer_editor_card.s30', " ، "))}`}
                    </span>
                  </div>
                  <CustomerVisitDaysPicker
                    value={assignedDays}
                    singleValue={assignedDays[0]}
                    disabled={disabled}
                    onChange={(days) => onRepDaysChange(rId, days)}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <Field
            label={__t('customers.customer_editor_card.s31', "أيام الزيارة الأسبوعية المجدولة للمحل")}
            hint={__t('customers.customer_editor_card.s32', "حدد الأيام التي يظهر فيها هذا المحل في خط سير المندوب")}
          >
            <Controller
              name="metadata.visit_days"
              control={form.control}
              render={({ field }) => (
                <CustomerVisitDaysPicker
                  value={field.value}
                  singleValue={form.watch('metadata.visit_day')}
                  disabled={disabled}
                  onChange={(days, primaryDay) => {
                    field.onChange(days);
                    form.setValue('metadata.visit_day', primaryDay, { shouldDirty: true });
                  }}
                />
              )}
            />
          </Field>
        )}
      </div>
    </div>
  );
}
