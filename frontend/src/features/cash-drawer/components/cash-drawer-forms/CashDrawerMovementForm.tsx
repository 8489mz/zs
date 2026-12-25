// Movement branch — shift picker, type select, counterpart picker, amount
// and reason. Pure move; the panel keeps all state and mounts this
// component with the movement values and callbacks.

import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangleIcon, ReceiptIcon, XIcon } from '@/shared/components/icons/AppIcons';
import { Field } from '@/shared/ui/field';
import { Controller, type UseFormReturn } from 'react-hook-form';
import { CustomSelect } from '@/shared/ui/custom-select';
import {
  isCashDrawerOutboundMovementType,
  isCashDrawerTransferType,
  isDrawerToDrawerTransferType,
} from '@/features/cash-drawer/lib/cash-drawer-movement-request-key';
import { MutationFeedback } from '@/shared/components/mutation-feedback';
import { SubmitButton } from '@/shared/components/submit-button';
import { formatCurrency } from '@/lib/format';
import type { CashBankAccountRow } from '@/features/cash-drawer/hooks/useCounterpartAccounts';
import type { MovementValues } from '@/features/cash-drawer/hooks/useCashDrawerPageController';
import type { CashierShift } from '@/types/domain';
import type { MutationLike } from './CashDrawerOpenForm';

interface CashDrawerMovementFormProps {
  movementForm: UseFormReturn<MovementValues>;
  movementMutation: MutationLike;
  openOptions: CashierShift[];
  myOpenShift?: CashierShift | null;
  isManager?: boolean;
  isBlindCloseMode?: boolean;
  cashBankAccounts: CashBankAccountRow[];
  accountsLoadFailed: boolean;
  accountsLoadForbidden: boolean;
  isTransferMovement: boolean;
  onMovementSubmit: () => void;
  onCloseForm: () => void;
  onGoToExpenses?: () => void;
}

export function CashDrawerMovementForm({
  movementForm,
  movementMutation,
  openOptions,
  myOpenShift,
  isManager,
  isBlindCloseMode = false,
  cashBankAccounts,
  accountsLoadFailed,
  accountsLoadForbidden,
  isTransferMovement,
  onMovementSubmit,
  onCloseForm,
  onGoToExpenses,
}: CashDrawerMovementFormProps) {
  const { t } = useTranslation();
  const hasAutoSelectedSafeRef = useRef(false);
  const watchedShiftId = String(movementForm.watch('shiftId') || '');
  const watchedType = movementForm.watch('type');
  const watchedCounterpartId = String(movementForm.watch('counterpartAccountId') || '');
  const watchedAmount = Number(movementForm.watch('amount') || 0);
  const watchedTargetShiftId = String(movementForm.watch('targetShiftId') || '');

  useEffect(() => {
    if (!isTransferMovement || hasAutoSelectedSafeRef.current || watchedCounterpartId) return;
    const defaultSafe = cashBankAccounts.find((a) => a.code === '1111');
    if (defaultSafe?.id) {
      hasAutoSelectedSafeRef.current = true;
      movementForm.setValue('counterpartAccountId', String(defaultSafe.id), { shouldDirty: false });
    }
  }, [isTransferMovement, watchedCounterpartId, cashBankAccounts, movementForm]);
  const sourceShift =
    openOptions.find((shift) => String(shift.id) === watchedShiftId) || myOpenShift || openOptions[0] || null;
  const isDrawerToDrawer = isDrawerToDrawerTransferType(watchedType);
  const isOutbound = isCashDrawerOutboundMovementType(watchedType);
  const sourceBranchId = String(sourceShift?.branchId || '');
  const sameBranchTargetShifts = openOptions.filter(
    (shift) => String(shift.id) !== String(sourceShift?.id || watchedShiftId) && String(shift.branchId || '') === sourceBranchId,
  );
  const hasKnownSourceCash =
    !isBlindCloseMode &&
    sourceShift != null &&
    sourceShift.expectedCash != null &&
    Number.isFinite(Number(sourceShift.expectedCash));
  const sourceAvailableCash = hasKnownSourceCash ? Math.max(0, Number(sourceShift.expectedCash)) : 0;
  const isInsufficientDrawerCash =
    isOutbound && hasKnownSourceCash && watchedAmount > 0 && watchedAmount > sourceAvailableCash + 0.0001;

  return (
    <>
        <div className="cash-drawer-modal-scroll">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px', borderBottom: '1px solid #f1f5f9', paddingBottom: '10px' }}>
            <h2 className="cash-drawer-form-title" style={{ margin: 0 }}>{t('cash_drawer.cash_drawer_forms_panel.s26', "تسجيل حركة درج النقدية")}</h2>
            <button
              type="button"
              onClick={onCloseForm}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '32px',
                height: '32px',
                borderRadius: '8px',
                border: '1px solid #e2e8f0',
                background: '#f8fafc',
                color: '#64748b',
                cursor: 'pointer',
                flexShrink: 0,
                padding: 0,
              }}
              title={t('common.close', 'إغلاق')}
            >
              <XIcon size={18} />
            </button>
          </div>
        <form className="form-grid" onSubmit={onMovementSubmit}>
          {isManager && openOptions.length > 1 ? (
            <Field label={t('cash_drawer.cash_drawer_forms_panel.s27', "وردية نقطة البيع المفتوحة")}>
              <Controller
                name="shiftId"
                control={movementForm.control}
                render={({ field }) => (
                  <CustomSelect
                    value={field.value}
                    onChange={(nextVal) => {
                      field.onChange(nextVal);
                      if (String(movementForm.getValues('targetShiftId') || '') === String(nextVal)) {
                        movementForm.setValue('targetShiftId', '');
                      }
                    }}
                    disabled={movementMutation.isPending}
                    options={[
                      { value: '', label: t('cash_drawer.cash_drawer_forms_panel.s28', "اختر وردية نقطة البيع") },
                      ...openOptions.map((shift) => ({
                        value: shift.id,
                        label: `${shift.openedByName || t('cash_drawer.cash_drawer_forms_panel.s29', "وردية نقطة بيع")}${shift.docNo ? ` — ${shift.docNo}` : ''}${!isBlindCloseMode ? ` (${formatCurrency(Math.max(0, Number(shift.expectedCash || 0)))})` : ''}${String(shift.id) === String(myOpenShift?.id) ? t('cash_drawer.cash_drawer_forms_panel.s30', " (ورديتي الحالية)") : ''}`,
                      })),
                    ]}
                  />
                )}
              />
            </Field>
          ) : (
            <Field label={t('cash_drawer.cash_drawer_forms_panel.s31', "وردية نقطة البيع")}>
              <div style={{
                padding: '10px 14px',
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '8px',
                fontSize: '0.9rem',
                fontWeight: 700,
                color: '#0f172a',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}>
                <span>{sourceShift?.openedByName || t('cash_drawer.cash_drawer_forms_panel.s32', "الوردية الحالية")}{sourceShift?.docNo ? ` — ${sourceShift.docNo}` : ''}</span>
                <span className="badge badge-success" style={{ fontSize: '0.75rem' }}>{t('cash_drawer.cash_drawer_forms_panel.s33', "وردية نشطة")}</span>
              </div>
            </Field>
          )}
          <Field label={t('cash_drawer.cash_drawer_forms_panel.s34', "النوع")}>
            <Controller
              name="type"
              control={movementForm.control}
              render={({ field }) => (
                <CustomSelect
                  value={field.value}
                  onChange={(value) => {
                    field.onChange(value);
                    if (!isCashDrawerTransferType(value)) {
                      movementForm.setValue('counterpartAccountId', '');
                    }
                    if (!isDrawerToDrawerTransferType(value)) {
                      movementForm.setValue('targetShiftId', '');
                    }
                  }}
                  disabled={movementMutation.isPending}
                  options={[
                    { value: 'safe_replenishment', label: t('cash_drawer.cash_drawer_forms_panel.s106', "تغذية الدرج من الخزنة") },
                    { value: 'safe_drop', label: t('cash_drawer.cash_drawer_forms_panel.s105', "تحويل للخزنة (إيداع آمن)") },
                    { value: 'drawer_transfer', label: 'تحويل مباشر إلى درج كاشير آخر (نفس الفرع)' },
                  ]}
                />
              )}
            />
          </Field>
          {onGoToExpenses ? (
            <div
              style={{
                gridColumn: '1 / -1',
                background: '#f8fafc',
                border: '1px solid #cbd5e1',
                borderRadius: '10px',
                padding: '10px 12px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: '1 1 260px' }}>
                <ReceiptIcon size={16} color="#170e5e" style={{ flexShrink: 0, marginTop: '2px' }} />
                <div style={{ fontSize: '12px', lineHeight: 1.5, color: '#334155' }}>
                  <div style={{ fontWeight: 700, color: '#0f172a' }}>هل تريد تسجيل مصروف من الدرج؟</div>
                  <div>المصروفات التشغيلية والنثرية تُسجّل من شاشة المصروفات بتصنيفها المحاسبي وتُخصم تلقائياً من الدرج مع إمكانية الإلغاء والعكس.</div>
                </div>
              </div>
              <button
                type="button"
                onClick={onGoToExpenses}
                style={{
                  padding: '6px 12px',
                  borderRadius: '8px',
                  border: '1px solid #170e5e',
                  background: '#ffffff',
                  color: '#170e5e',
                  fontSize: '12px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                تسجيل مصروف من الدرج
              </button>
            </div>
          ) : null}
          {isTransferMovement && (
            <Field
              label={t('cash_drawer.cash_drawer_forms_panel.s107', "الحساب المقابل (خزنة / بنك)")}
              hint={accountsLoadForbidden ? t('cash_drawer.cash_drawer_forms_panel.s110', "تعذّر تحميل الحسابات — لا تملك الصلاحية المطلوبة") : accountsLoadFailed ? t('cash_drawer.cash_drawer_forms_panel.s111', "تعذّر تحميل الحسابات — حاول مرة أخرى") : cashBankAccounts.length === 0 ? t('cash_drawer.cash_drawer_forms_panel.s109', "لا توجد حسابات نقدية أو بنكية نشطة") : undefined}
            >
              <Controller
                name="counterpartAccountId"
                control={movementForm.control}
                render={({ field }) => (
                  <CustomSelect
                    value={field.value || ''}
                    onChange={field.onChange}
                    disabled={movementMutation.isPending}
                    options={[
                      { value: '', label: t('cash_drawer.cash_drawer_forms_panel.s108', "اختر الحساب المقابل") },
                      ...cashBankAccounts.map((a) => ({
                        value: String(a.id),
                        label: `${a.code} — ${a.nameAr || a.nameEn || a.code}`,
                      })),
                    ]}
                  />
                )}
              />
            </Field>
          )}
          {isDrawerToDrawer && (
            <Field
              label="الدرج / الوردية المستقبلة (نفس الفرع)"
              hint={
                sameBranchTargetShifts.length === 0
                  ? 'لا توجد وردية مفتوحة أخرى في نفس الفرع للتحويل إليها حالياً.'
                  : 'يُشترط اعتماد المدير؛ يتم الخصم من الدرج المُرسِل والإيداع في الدرج المستقبِل لحظياً.'
              }
            >
              <Controller
                name="targetShiftId"
                control={movementForm.control}
                render={({ field }) => (
                  <CustomSelect
                    value={field.value || ''}
                    onChange={field.onChange}
                    disabled={movementMutation.isPending || sameBranchTargetShifts.length === 0}
                    options={[
                      { value: '', label: 'اختر الوردية المستقبلة...' },
                      ...sameBranchTargetShifts.map((shift) => ({
                        value: String(shift.id),
                        label: `${shift.openedByName || 'وردية'}${shift.docNo ? ` — ${shift.docNo}` : ''}${!isBlindCloseMode ? ` (متاح: ${formatCurrency(Math.max(0, Number(shift.expectedCash || 0)))})` : ''}`,
                      })),
                    ]}
                  />
                )}
              />
            </Field>
          )}
          <Field
            label={t('cash_drawer.cash_drawer_forms_panel.s37', "المبلغ")}
            hint={
              isOutbound && !isBlindCloseMode && sourceShift
                ? `المتاح حالياً في الدرج: ${formatCurrency(sourceAvailableCash)}`
                : undefined
            }
          >
            <input inputMode="decimal" type="number" step="0.01" {...movementForm.register('amount', { valueAsNumber: true })} disabled={movementMutation.isPending} onFocus={(e) => e.target.select()} />
          </Field>
          {isInsufficientDrawerCash && (
            <div
              role="alert"
              style={{
                gridColumn: '1 / -1',
                background: '#fef2f2',
                border: '1px solid #fecaca',
                borderRadius: '10px',
                padding: '10px 12px',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '8px',
                fontSize: '12.5px',
                lineHeight: 1.5,
                color: '#7f1d1d',
              }}
            >
              <AlertTriangleIcon size={16} color="#dc2626" style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <div style={{ fontWeight: 700, color: '#991b1b', marginBottom: '2px' }}>
                  رصيد الدرج لا يكفي لتغطية هذا المبلغ
                </div>
                <div>
                  المتاح حالياً في الدرج {formatCurrency(sourceAvailableCash)} بينما المبلغ المدخل {formatCurrency(watchedAmount)}. لا يُسمح بجعل رصيد الدرج سالباً.
                </div>
              </div>
            </div>
          )}
          <Field label={t('cash_drawer.cash_drawer_forms_panel.s38', "سبب الحركة *")}><textarea rows={2} placeholder={t('cash_drawer.cash_drawer_forms_panel.s39', "اكتب سبب الصرف أو الإيداع بوضوح")} required {...movementForm.register('note', { required: true })} disabled={movementMutation.isPending} /></Field>
          <MutationFeedback isError={movementMutation.isError} isSuccess={movementMutation.isSuccess} error={movementMutation.error} errorFallback={t('cash_drawer.cash_drawer_forms_panel.s40', "تعذر تسجيل الحركة")} successText={t('cash_drawer.cash_drawer_forms_panel.s41', "تم تسجيل حركة درج النقدية بنجاح.")} />
          <SubmitButton
            type="submit"
            isPending={movementMutation.isPending}
            disabled={
              !watchedShiftId ||
              !(watchedAmount > 0) ||
              !String(movementForm.watch('note') || '').trim() ||
              (isTransferMovement && !movementForm.watch('counterpartAccountId')) ||
              (isDrawerToDrawer && !watchedTargetShiftId) ||
              isInsufficientDrawerCash
            }
            idleText={t('cash_drawer.cash_drawer_forms_panel.s42', "حفظ الحركة")}
            pendingText={t('cash_drawer.cash_drawer_forms_panel.s43', "جارٍ الحفظ...")}
          />
        </form>
        </div>
    </>
  );
}
