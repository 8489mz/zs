// Close branch — counted cash, electronic methods (row elements passed in
// as ReactNode props), password + notes, expected-cash breakdown, variance
// and manager approvals. Pure move; the panel keeps all state.

import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Field } from '@/shared/ui/field';
import { Controller, type UseFormReturn } from 'react-hook-form';
import { CustomSelect } from '@/shared/ui/custom-select';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { formatCurrency } from '@/lib/format';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { currencyMoneyDigits, roundMoneyValue } from '@/shared/utils/money';
import { MutationFeedback } from '@/shared/components/mutation-feedback';
import { PasswordReveal } from '@/shared/components/password-reveal';
import { Button } from '@/shared/ui/button';
import { printZReport } from '@/shared/utils/cash-drawer-receipt';
import { fetchAndPrintShiftSoldItems } from '@/shared/utils/shift-sold-items-receipt';
import { AlertTriangleIcon, BuildingIcon, PrinterIcon, ReceiptIcon } from '@/shared/components/icons/AppIcons';
import { SubmitButton } from '@/shared/components/submit-button';
import { CashIcon } from './cash-drawer-form-icons';
import type { CashBankAccountRow } from '@/features/cash-drawer/hooks/useCounterpartAccounts';
import type { CashierShift } from '@/types/domain';
import type { CloseShiftValues } from '@/features/cash-drawer/hooks/useCashDrawerPageController';
import type { MutationLike } from './CashDrawerOpenForm';

interface CashDrawerCloseFormProps {
  closeForm: UseFormReturn<CloseShiftValues>;
  closeMutation: MutationLike;
  onCloseSubmit: () => void;
  onCloseForm: () => void;
  isManager?: boolean;
  myOpenShift?: CashierShift | null;
  openOptions: CashierShift[];
  selectedCloseShift: CashierShift | null;
  closeOpeningCash: number;
  closeCashSalesTotal: number;
  closeCardSalesTotal: number;
  closeWalletSalesTotal?: number;
  closeInstapaySalesTotal?: number;
  closeDeliverySalesTotal: number;
  closeServiceCashTotal: number;
  closeCreditSalesTotal: number;
  closeSaleReturnCashRefundTotal: number;
  closeCashDrawerMovementTotal: number;
  closeExpensesTotal: number;
  closeSupplierPaymentsTotal: number;
  closeCustomerCollectionsTotal: number;
  closeCancelledSaleCashTotal: number;
  closeShiftSalesTotal: number;
  isBlindCloseMode?: boolean;
  closeExpectedCash: number;
  closeVariancePreview: number;
  closeNoteValue: string;
  showOpenTablesOverride: boolean;
  offlinePendingCount: number;
  cashBankAccounts?: CashBankAccountRow[];
  cardRow: ReactNode;
  walletRow: ReactNode;
  instapayRow: ReactNode;
}

export function CashDrawerCloseForm({
  closeForm,
  closeMutation,
  onCloseSubmit,
  onCloseForm,
  isManager,
  myOpenShift,
  openOptions,
  selectedCloseShift,
  closeOpeningCash,
  closeCashSalesTotal,
  closeCardSalesTotal,
  closeWalletSalesTotal = 0,
  closeInstapaySalesTotal = 0,
  closeDeliverySalesTotal,
  closeServiceCashTotal,
  closeCreditSalesTotal,
  closeSaleReturnCashRefundTotal,
  closeCashDrawerMovementTotal,
  closeExpensesTotal,
  closeSupplierPaymentsTotal,
  closeCustomerCollectionsTotal,
  closeCancelledSaleCashTotal,
  closeShiftSalesTotal,
  isBlindCloseMode,
  closeExpectedCash,
  closeVariancePreview,
  closeNoteValue,
  showOpenTablesOverride,
  offlinePendingCount,
  cashBankAccounts = [],
  cardRow,
  walletRow,
  instapayRow,
}: CashDrawerCloseFormProps) {
  const { t } = useTranslation();
  const bookDigits = currencyMoneyDigits(getGlobalSystemCurrency());
  const isNegativeExpectedCash = !isBlindCloseMode && roundMoneyValue(Number(closeExpectedCash || 0), bookDigits) < 0;
  const watchedCountedCash = Number(closeForm.watch('countedCash') || 0);
  const safeCountedCash = Number.isFinite(watchedCountedCash) && watchedCountedCash > 0 ? watchedCountedCash : 0;
  const watchedSweepToSafe = Boolean(closeForm.watch('sweepToSafe'));
  const watchedRetainedCash = Number(closeForm.watch('retainedDrawerCash') || 0);
  const watchedSweepAccountId = String(closeForm.watch('safeSweepAccountId') || '');
  const defaultSafeAccount = cashBankAccounts.find((account) => account.code === '1111') || cashBankAccounts[0] || null;
  const isRetainedCashInvalid =
    !isBlindCloseMode &&
    watchedSweepToSafe &&
    (!Number.isFinite(watchedRetainedCash) || watchedRetainedCash < 0 || watchedRetainedCash > safeCountedCash + 0.0001);
  const computedSafeSweepAmount =
    !isBlindCloseMode && watchedSweepToSafe && !isRetainedCashInvalid && safeCountedCash > 0
      ? roundMoneyValue(Math.max(0, safeCountedCash - Math.max(0, watchedRetainedCash)), bookDigits)
      : 0;

  useEffect(() => {
    if (watchedSweepToSafe && !watchedSweepAccountId && defaultSafeAccount?.id) {
      closeForm.setValue('safeSweepAccountId', String(defaultSafeAccount.id), { shouldDirty: false });
    }
  }, [watchedSweepToSafe, watchedSweepAccountId, defaultSafeAccount?.id, closeForm]);
  return (
    <>
          <form className="form-grid" onSubmit={onCloseSubmit}>
            {isManager && openOptions.length > 1 ? (
              <Field label={t('cash_drawer.cash_drawer_forms_panel.s51', "وردية نقطة البيع المفتوحة")}>
                <Controller
                  name="shiftId"
                  control={closeForm.control}
                  render={({ field }) => (
                    <CustomSelect
                      value={field.value}
                      onChange={field.onChange}
                      disabled={closeMutation.isPending}
                      options={[
                        { value: '', label: t('cash_drawer.cash_drawer_forms_panel.s52', "اختر وردية نقطة البيع") },
                        ...openOptions.map((shift) => ({
                          value: shift.id,
                          label: `${shift.openedByName || t('cash_drawer.cash_drawer_forms_panel.s53', "وردية نقطة بيع")}${shift.docNo ? ` — ${shift.docNo}` : ''}${String(shift.id) === String(myOpenShift?.id) ? t('cash_drawer.cash_drawer_forms_panel.s54', " (ورديتي الحالية)") : ''}`,
                        })),
                      ]}
                    />
                  )}
                />
              </Field>
            ) : null}

            {isBlindCloseMode ? (
              <>
                {/* 1. Cash Section */}
                <div
                  style={{
                    gridColumn: '1 / -1',
                    background: '#f0fdf4',
                    border: '1.5px solid #bbf7d0',
                    borderRadius: '10px',
                    padding: '14px 16px',
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div
                      style={{
                        width: '36px',
                        height: '36px',
                        borderRadius: '8px',
                        background: '#ffffff',
                        border: '1px solid #86efac',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <CashIcon size={20} color="#16a34a" />
                    </div>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: '0.95rem', color: '#14532d' }}>{t('cash_drawer.cash_drawer_forms_panel.s55', "النقدية المعدودة في درج النقدية")}</div>
                      <div style={{ fontSize: '0.75rem', color: '#15803d' }}>{t('cash_drawer.cash_drawer_forms_panel.s56', "المبلغ النقدي (الكاش) الفعلي الموجود داخل الدرج")}</div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '0.85rem', fontWeight: 600, color: '#166534' }}>{t('cash_drawer.cash_drawer_forms_panel.s57', "المبلغ الفعلي:")}</span>
                    <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                      <input inputMode="decimal"
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder="0.00"
                        className="no-spin-arrows"
                        {...closeForm.register('countedCash', { valueAsNumber: true })}
                        disabled={closeMutation.isPending}
                        onFocus={(e) => e.target.select()}
                        style={{
                          width: '140px',
                          padding: '7px 30px 7px 12px',
                          fontSize: '1rem',
                          fontWeight: 800,
                          textAlign: 'center',
                          borderRadius: '6px',
                          border: '1.5px solid #86efac',
                          background: '#ffffff',
                          color: '#14532d',
                          MozAppearance: 'textfield',
                        }}
                      />
                      <span style={{ position: 'absolute', left: '8px', fontSize: '0.75rem', color: '#16a34a', pointerEvents: 'none' }}><CurrencySymbol /></span>
                    </div>
                  </div>
                </div>

                {/* 2. Electronic Payment Methods Section */}
                <div style={{ gridColumn: '1 / -1', marginTop: '6px', marginBottom: '4px' }}>
                  <div style={{ fontSize: '0.9rem', fontWeight: 800, color: '#1e293b', marginBottom: '8px' }}>
                    {t('cash_drawer.cash_drawer_forms_panel.s58', "المدفوعات الإلكترونية وماكينات الدفع")}
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {/* Card / Visa / K-NET */}
                    {cardRow}

                    {/* Wallets */}
                    {walletRow}

                    {/* InstaPay / K-NET Electronic Links */}
                    {instapayRow}
                  </div>
                </div>

                {/* 3. Password & Optional Notes in Responsive Row */}
                <div className="close-shift-auth-row">
                  <div className="close-shift-note-col">
                    <Field label={t('cash_drawer.cash_drawer_forms_panel.s71', "ملاحظات الإغلاق (اختياري)")}>
                      <input
                        type="text"
                        placeholder={t('cash_drawer.cash_drawer_forms_panel.s72', "أية ملاحظات خاصة بوردية اليوم...")}
                        {...closeForm.register('note')}
                        disabled={closeMutation.isPending}
                        style={{ width: '100%' }}
                      />
                    </Field>
                  </div>

                  <div className="close-shift-pin-col">
                    <Field label={t('cash_drawer.cash_drawer_forms_panel.s73', "كلمة مرور المستخدم الحالي (تأكيد الإغلاق)")}>
                      <PasswordReveal>
                        <input
                          type="password"
                          aria-label={t('cash_drawer.cash_drawer_forms_panel.s73', "كلمة مرور المستخدم الحالي (تأكيد الإغلاق)")}
                          placeholder={t('cash_drawer.cash_drawer_forms_panel.s74', "أدخل كلمة المرور لتأكيد الإغلاق")}
                          required
                          {...closeForm.register('managerPin')}
                          autoComplete="new-password"
                          data-lpignore="true"
                          data-1p-ignore="true"
                          data-form-type="other"
                          autoCorrect="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          disabled={closeMutation.isPending}
                          style={{ width: '100%' }}
                        />
                      </PasswordReveal>
                    </Field>
                  </div>
                </div>

                <div className="muted small" style={{ gridColumn: '1 / -1' }}>
                  {t('cash_drawer.cash_drawer_forms_panel.s75', "سيتم تسجيل الإقرار وإرسال وردية نقطة البيع في انتظار مراجعة واعتماد الإدارة.")}
                </div>
              </>
            ) : (
              <>
                <Field label={t('cash_drawer.cash_drawer_forms_panel.s76', "النقدية المتوقعة")}><input value={formatCurrency(closeExpectedCash)} disabled readOnly /></Field>
                {selectedCloseShift ? (
                  <div className="close-shift-financial-card">
                    <div className="close-shift-financial-grid">
                      <div className="close-shift-fin-item">
                        <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s116', "رصيد الفتح")}</span>
                        <strong className="close-shift-fin-value">{formatCurrency(closeOpeningCash)}</strong>
                      </div>
                      <div className="close-shift-fin-item">
                        <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s77', "مبيعات نقدي")}</span>
                        <strong className="close-shift-fin-value tone-green">{formatCurrency(closeCashSalesTotal)}</strong>
                      </div>
                      <div className="close-shift-fin-item">
                        <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s78', "مبيعات فيزا")}</span>
                        <strong className="close-shift-fin-value tone-blue">{formatCurrency(closeCardSalesTotal)}</strong>
                      </div>
                      <div className="close-shift-fin-item">
                        <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s119', "محافظ إلكترونية")}</span>
                        <strong className="close-shift-fin-value tone-purple">{formatCurrency(closeWalletSalesTotal)}</strong>
                      </div>
                      <div className="close-shift-fin-item">
                        <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s120', "تحويلات إنستاباي")}</span>
                        <strong className="close-shift-fin-value tone-teal">{formatCurrency(closeInstapaySalesTotal)}</strong>
                      </div>
                      {closeDeliverySalesTotal > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s79', "مبيعات دليفري")}</span>
                          <strong className="close-shift-fin-value">{formatCurrency(closeDeliverySalesTotal)}</strong>
                        </div>
                      ) : null}
                      {closeServiceCashTotal > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s80', "خدمات نقدي")}</span>
                          <strong className="close-shift-fin-value">{formatCurrency(closeServiceCashTotal)}</strong>
                        </div>
                      ) : null}
                      {closeCreditSalesTotal > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s81', "مبيعات آجل")}</span>
                          <strong className="close-shift-fin-value">{formatCurrency(closeCreditSalesTotal)}</strong>
                        </div>
                      ) : null}
                      {closeSaleReturnCashRefundTotal > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s82', "مرتجعات نقدي")}</span>
                          <strong className="close-shift-fin-value tone-red">-{formatCurrency(closeSaleReturnCashRefundTotal)}</strong>
                        </div>
                      ) : null}
                      {closeCashDrawerMovementTotal !== 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s83', "حركات درج النقدية")}</span>
                          <strong className={`close-shift-fin-value ${closeCashDrawerMovementTotal < 0 ? 'tone-red' : 'tone-green'}`}>
                            {formatCurrency(closeCashDrawerMovementTotal)}
                          </strong>
                        </div>
                      ) : null}
                      {closeExpensesTotal > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s84', "مصروفات مسجلة")}</span>
                          <strong className="close-shift-fin-value tone-red">-{formatCurrency(closeExpensesTotal)}</strong>
                        </div>
                      ) : null}
                      {closeSupplierPaymentsTotal > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s85', "دفعات موردين")}</span>
                          <strong className="close-shift-fin-value tone-red">-{formatCurrency(closeSupplierPaymentsTotal)}</strong>
                        </div>
                      ) : null}
                      {closeCustomerCollectionsTotal > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s117', "تحصيلات عملاء نقدي")}</span>
                          <strong className="close-shift-fin-value tone-green">+{formatCurrency(closeCustomerCollectionsTotal)}</strong>
                        </div>
                      ) : null}
                      {closeCancelledSaleCashTotal > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s118', "نقدية فواتير ملغاة")}</span>
                          <strong className="close-shift-fin-value tone-green">+{formatCurrency(closeCancelledSaleCashTotal)}</strong>
                        </div>
                      ) : null}
                      <div className="close-shift-fin-item close-shift-fin-highlight">
                        <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s86', "إجمالي مبيعات الفواتير")}</span>
                        <strong className="close-shift-fin-value tone-primary">{formatCurrency(closeShiftSalesTotal)}</strong>
                      </div>
                      {Number(selectedCloseShift.freelanceDeliveryFeeTotal || 0) > 0 ? (
                        <>
                          <div className="close-shift-fin-item">
                            <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s87', "(-) رسوم طيارين")}</span>
                            <strong className="close-shift-fin-value tone-red">-{formatCurrency(selectedCloseShift.freelanceDeliveryFeeTotal || 0)}</strong>
                          </div>
                          <div className="close-shift-fin-item close-shift-fin-highlight">
                            <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s88', "صافي مبيعات المتجر")}</span>
                            <strong className="close-shift-fin-value tone-green">{formatCurrency(closeShiftSalesTotal - Number(selectedCloseShift.freelanceDeliveryFeeTotal || 0))}</strong>
                          </div>
                        </>
                      ) : null}
                      {Number(selectedCloseShift.tipSalesTotal || 0) > 0 ? (
                        <div className="close-shift-fin-item">
                          <span className="close-shift-fin-label">{t('cash_drawer.cash_drawer_forms_panel.s89', "إكراميات مستحقة للعمالة (Tips)")}</span>
                          <strong className="close-shift-fin-value tone-primary">{formatCurrency(selectedCloseShift.tipSalesTotal || 0)}</strong>
                        </div>
                      ) : null}
                    </div>
                    <div className="close-shift-fin-footnote">
                      {t('cash_drawer.cash_drawer_forms_panel.s90', "النقدية المتوقعة = رصيد الفتح + مبيعات وخدمات النقدي + تحصيلات العملاء + نقدية الفواتير الملغاة - مرتجعات النقدي + حركات الدرج - المصروفات - دفعات الموردين.")}{' '}
                      {t('cash_drawer.cash_drawer_forms_panel.s121', "(مبيعات الفيزا والمحافظ وإنستاباي والآجل تُحتسب ضمن إجمالي المبيعات ولا تدخل درج النقدية.)")}
                    </div>
                  </div>
                ) : null}
                <Field label={t('cash_drawer.cash_drawer_forms_panel.s91', "المبلغ المعدود")}><input inputMode="decimal" type="number" min="0" step="0.01" className="no-spin-arrows" {...closeForm.register('countedCash', { valueAsNumber: true })} disabled={closeMutation.isPending} onFocus={(e) => e.target.select()} /></Field>

                {isNegativeExpectedCash ? (
                  <div
                    role="alert"
                    style={{
                      gridColumn: '1 / -1',
                      background: '#fef2f2',
                      border: '1px solid #fecaca',
                      borderRadius: '10px',
                      padding: '10px 14px',
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '10px',
                      fontSize: '12.5px',
                      lineHeight: 1.55,
                      color: '#7f1d1d',
                    }}
                  >
                    <AlertTriangleIcon size={18} color="#dc2626" style={{ flexShrink: 0, marginTop: '2px' }} />
                    <div>
                      <div style={{ fontWeight: 800, color: '#991b1b', marginBottom: '2px' }}>
                        لا يمكن إغلاق الوردية برصيد نقدية متوقع سالب ({formatCurrency(closeExpectedCash)})
                      </div>
                      <div>
                        إغلاق الوردية على رصيد سالب يسجّل زيادة نقدية وهمية في الأرباح. قم أولاً بعكس حركة السحب من تفاصيل الوردية المفتوحة في الجدول (أو إلغاء المصروف من شاشة المصروفات) ثم أعد تسجيله من «الخزينة الرئيسية»، أو سجّل «تغذية الدرج من الخزنة» لتغطية العجز قبل الإغلاق.
                      </div>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{
                      gridColumn: '1 / -1',
                      background: watchedSweepToSafe ? '#f0fdf4' : '#f8fafc',
                      border: `1px solid ${watchedSweepToSafe ? '#bbf7d0' : '#e2e8f0'}`,
                      borderRadius: '10px',
                      padding: '10px 14px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                    }}
                  >
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        cursor: closeMutation.isPending ? 'not-allowed' : 'pointer',
                        margin: 0,
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 700, color: '#0f172a' }}>
                        <input
                          type="checkbox"
                          {...closeForm.register('sweepToSafe')}
                          disabled={closeMutation.isPending}
                          style={{ width: '16px', height: '16px', accentColor: '#170e5e', cursor: 'pointer' }}
                        />
                        <BuildingIcon size={15} color="#170e5e" />
                        <span>توريد النقدية المعدودة إلى الخزينة الرئيسية (1111) عند الإغلاق</span>
                      </span>
                      <span style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
                        يرحّل الحصيلة للخزينة تلقائياً لتمويل المصروفات القادمة بدون سالب
                      </span>
                    </label>

                    {watchedSweepToSafe ? (
                      <>
                        <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: '10px' }}>
                          <Field label="حساب الخزينة / البنك المستقبِل">
                            <Controller
                              name="safeSweepAccountId"
                              control={closeForm.control}
                              render={({ field }) => (
                                <CustomSelect
                                  value={field.value || ''}
                                  onChange={field.onChange}
                                  disabled={closeMutation.isPending}
                                  searchable={false}
                                  options={[
                                    { value: '', label: 'الخزينة الآمنة الافتراضية (1111)' },
                                    ...cashBankAccounts.map((acc) => ({
                                      value: String(acc.id),
                                      label: `${acc.code} — ${acc.nameAr || acc.nameEn || acc.code}`,
                                    })),
                                  ]}
                                />
                              )}
                            />
                          </Field>

                          <Field label="العهدة المتروكة بالدرج للوردية القادمة">
                            <input inputMode="decimal"
                              type="number"
                              min="0"
                              step="0.01"
                              placeholder="0.00"
                              className="no-spin-arrows"
                              {...closeForm.register('retainedDrawerCash', { valueAsNumber: true })}
                              disabled={closeMutation.isPending}
                              onFocus={(e) => e.target.select()}
                            />
                          </Field>
                        </div>

                        {isRetainedCashInvalid ? (
                          <div style={{ fontSize: '12px', fontWeight: 700, color: '#b91c1c' }}>
                            العهدة المتروكة بالدرج لا يمكن أن تكون سالبة أو أكبر من المبلغ المعدود ({formatCurrency(safeCountedCash)}).
                          </div>
                        ) : (
                          <div
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              background: '#ffffff',
                              border: '1px solid #bbf7d0',
                              borderRadius: '8px',
                              padding: '7px 12px',
                              fontSize: '12.5px',
                            }}
                          >
                            <span>
                              يُورَّد للخزينة عند الإغلاق:{' '}
                              <strong style={{ color: '#15803d', fontWeight: 800 }}>
                                {formatCurrency(computedSafeSweepAmount)}
                              </strong>
                            </span>
                            <span>
                              يبقى عهدة في الدرج للوردية القادمة:{' '}
                              <strong style={{ color: '#0f172a', fontWeight: 800 }}>
                                {formatCurrency(Math.max(0, safeCountedCash - computedSafeSweepAmount))}
                              </strong>
                            </span>
                          </div>
                        )}
                      </>
                    ) : null}
                  </div>
                )}

                <div className="close-shift-auth-row">
                  <div className="close-shift-note-col">
                    <Field label={t('cash_drawer.cash_drawer_forms_panel.s92', "ملاحظة الإغلاق")}>
                      <input
                        type="text"
                        placeholder={closeVariancePreview !== 0 ? t('cash_drawer.cash_drawer_forms_panel.s93', "اشرح سبب الفرق قبل إغلاق الوردية") : t('cash_drawer.cash_drawer_forms_panel.s94', "اختياري عند عدم وجود فرق")}
                        {...closeForm.register('note')}
                        disabled={closeMutation.isPending}
                        style={{ width: '100%' }}
                      />
                    </Field>
                  </div>

                  <div className="close-shift-pin-col">
                    <Field label={t('cash_drawer.cash_drawer_forms_panel.s95', "كلمة مرور المستخدم الحالي (تأكيد الإغلاق)")}>
                      <PasswordReveal>
                        <input
                          type="password"
                          aria-label={t('cash_drawer.cash_drawer_forms_panel.s95', "كلمة مرور المستخدم الحالي (تأكيد الإغلاق)")}
                          placeholder={t('cash_drawer.cash_drawer_forms_panel.s96', "أدخل كلمة المرور لتأكيد الإغلاق")}
                          required
                          {...closeForm.register('managerPin')}
                          autoComplete="new-password"
                          data-lpignore="true"
                          data-1p-ignore="true"
                          data-form-type="other"
                          autoCorrect="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          disabled={closeMutation.isPending}
                          style={{ width: '100%' }}
                        />
                      </PasswordReveal>
                    </Field>
                  </div>
                </div>

                <div className={closeVariancePreview !== 0 ? 'warning-box' : 'muted small'} style={{ gridColumn: '1 / -1' }}>
                  {t('cash_drawer.cash_drawer_forms_panel.s97', "الفرق المتوقع بعد الإغلاق:")} <strong>{formatCurrency(closeVariancePreview)}</strong>
                  {closeVariancePreview !== 0 ? t('cash_drawer.cash_drawer_forms_panel.s98', " — يلزم كتابة ملاحظة قبل إغلاق وردية نقطة البيع مع وجود فرق.") : ''}
                </div>

              </>
            )}

            {showOpenTablesOverride ? (
              <div style={{ gridColumn: '1 / -1', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '10px', padding: '12px 16px' }}>
                <div style={{ fontWeight: 800, color: '#92400e', marginBottom: '8px' }}>
                  {t('cash_drawer.cash_drawer_forms_panel.s122', "توجد طاولات مفتوحة أو فواتير مسودة في هذه الوردية. للإغلاق رغم ذلك اكتب سبب التجاوز (10 أحرف على الأقل).")}
                </div>
                <div className="close-shift-auth-row">
                  <div className="close-shift-pin-col">
                    <Field label={t('cash_drawer.cash_drawer_forms_panel.s125', "سبب التجاوز (10 أحرف على الأقل)")}>
                      <input
                        type="text"
                        placeholder={t('cash_drawer.cash_drawer_forms_panel.s126', "مثال: الطاولة ستنتقل إلى وردية المساء")}
                        {...closeForm.register('openTablesOverrideReason')}
                        disabled={closeMutation.isPending}
                        style={{ width: '100%' }}
                      />
                    </Field>
                  </div>
                </div>
              </div>
            ) : null}

            <MutationFeedback isError={closeMutation.isError} isSuccess={closeMutation.isSuccess} error={closeMutation.error} errorFallback={t('cash_drawer.cash_drawer_forms_panel.s99', "تعذر إغلاق وردية نقطة البيع")} successText={t('cash_drawer.cash_drawer_forms_panel.s100', "تم إغلاق وردية نقطة البيع بنجاح.")} />
            {closeMutation.isSuccess && selectedCloseShift && !isBlindCloseMode ? (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', margin: '8px 0', width: '100%' }}>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => printZReport(selectedCloseShift)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    width: '100%',
                    justifyContent: 'center',
                    fontWeight: 700,
                    background: '#f8fafc',
                    border: '1.5px solid #cbd5e1',
                  }}
                >
                  <PrinterIcon size={16} color="#170e5e" />
                  <span>{t('cash_drawer.cash_drawer_forms_panel.s101', "طباعة تقرير Z النهائي (Z-Report)")}</span>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => void fetchAndPrintShiftSoldItems(String(selectedCloseShift.id))}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    width: '100%',
                    justifyContent: 'center',
                    fontWeight: 700,
                    background: '#f0fdf4',
                    border: '1.5px solid #bbf7d0',
                    color: '#166534',
                  }}
                >
                  <ReceiptIcon size={16} color="#166534" />
                  <span>{t('cash_drawer.cash_drawer_forms_panel.sold_items_receipt', "مبيعات أصناف الوردية (ريسيت)")}</span>
                </Button>
              </div>
            ) : null}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '10px', width: '100%' }}>
              <Button
                type="button"
                variant="secondary"
                onClick={onCloseForm}
                style={{ minHeight: '42px', padding: '0 16px', fontWeight: 700, fontSize: '0.9rem', whiteSpace: 'nowrap', flexShrink: 0 }}
              >
                {t('common.cancel', 'إلغاء')}
              </Button>
              <SubmitButton
                type="submit"
                isPending={closeMutation.isPending}
                disabled={
                  offlinePendingCount !== 0 ||
                  !closeForm.watch('shiftId') ||
                  isNegativeExpectedCash ||
                  isRetainedCashInvalid ||
                  (!isBlindCloseMode && closeVariancePreview !== 0 && !closeNoteValue) ||
                  !closeForm.watch('managerPin')
                }
                idleText={isBlindCloseMode ? t('cash_drawer.cash_drawer_forms_panel.s102', "إرسال إقرار الإغلاق") : t('cash_drawer.cash_drawer_forms_panel.s103', "إغلاق وردية نقطة البيع")}
                pendingText={t('cash_drawer.cash_drawer_forms_panel.s104', "جارٍ الإغلاق...")}
                style={{ flex: 1, minHeight: '42px', fontSize: '0.95rem', fontWeight: 800 }}
              />
            </div>
          </form>
    </>
  );
}
