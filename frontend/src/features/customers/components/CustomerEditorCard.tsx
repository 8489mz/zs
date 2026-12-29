import { useTranslation } from 'react-i18next';
import { useState, useEffect, useMemo, useRef, type CSSProperties } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/app/query-keys';
import { Button } from '@/shared/ui/button';
import { Field } from '@/shared/ui/field';
import { CustomSelect } from '@/shared/ui/custom-select';
import { MutationFeedback } from '@/shared/components/mutation-feedback';
import { SubmitButton } from '@/shared/components/submit-button';
import { DraftStateNotice } from '@/shared/components/draft-state-notice';
import { useUnsavedChangesGuard } from '@/shared/hooks/use-unsaved-changes-guard';
import { useUpdateCustomerMutation } from '@/features/customers/hooks/useCustomerActions';
import { customerFormSchema, type CustomerFormInput, type CustomerFormOutput } from '@/features/customers/schemas/customer.schema';
import { z } from 'zod';
import type { Customer } from '@/types/domain';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import { useAuthStore } from '@/stores/auth-store';
import { resolvePartnerVerticalGates } from '@/shared/verticals/vertical-scope';
import { openQuickPartyDialog } from '@/shared/lib/quick-party-dialog';
import { formatCurrency } from '@/lib/format';
import { useCustomerProfile } from '@/features/customers/constants/customer-profiles';
import { deliveryRepsApi, type DeliveryRep } from '@/shared/api/delivery-reps.api';
import { toast } from '@/shared/components/system-alert';
import { hasRouteScheduleToApply } from './CustomerForm';
import { priceListsApi } from '@/features/sales';
import { customersApi } from '@/shared/api/customers.api';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import { CustomerDistributionScheduleTab, type CustomerRepScheduleItem } from './CustomerDistributionScheduleTab';
import { FreightPortalPinCard } from './FreightPortalPinCard';
import {
  UsersIcon,
  MapPinIcon,
  CreditCardIcon,
  TrashIcon,
  RotateCcwIcon,
  LockIcon,
} from '@/shared/components/icons/AppIcons';

type CustomerEditorTab = 'details' | 'distribution' | 'freight';

function resolveCustomerTabStyle(active: boolean): CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    height: '34px',
    padding: '0 12px',
    borderRadius: '8px',
    border: active ? '1px solid #170e5e' : '1px solid #e2e8f0',
    background: active ? '#170e5e' : '#ffffff',
    color: active ? '#ffffff' : '#334155',
    fontSize: '12.5px',
    fontWeight: 600,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    transition: 'none',
    boxSizing: 'border-box',
  };
}

function hasStoredDistributionMetadata(meta: Record<string, any> | undefined): boolean {
  if (!meta) return false;
  return Boolean(
    meta.route ||
      meta.district ||
      meta.customer_code ||
      meta.location_url ||
      meta.visit_day ||
      (Array.isArray(meta.visit_days) && meta.visit_days.length > 0) ||
      meta.assigned_rep_id ||
      (Array.isArray(meta.assigned_rep_ids) && meta.assigned_rep_ids.length > 0),
  );
}
export interface CustomerEditorCardProps {
  customer?: Customer;
  onSaved?: () => void;
  onDeleteCustomer?: () => void;
  deleteLabel?: string;
}
type RepScheduleItem = CustomerRepScheduleItem;

// INV-CUSTOMER-EDIT-ROUTE-PERSISTS (round 4, package 1): the
// Distribution values staged here at submit time for the post-save
// route-schedule write (see the mutation onSuccess below). The update
// payload already carries them in metadata; this write is what
// applies them to the routes table the same way the create form does.
interface PendingRouteSchedule {
  customerId: number;
  route?: string;
  assignedRepId?: number | null;
  assignedRepIds?: number[];
  assignedRepName?: string;
  visitDays?: string[];
  locationUrl?: string;
  customerCode?: string;
  district?: string;
  repSchedules?: RepScheduleItem[];
}

/* F14 (van trial problem 16): the opening-balance input below is
 * DISABLED — it only displays the stored customers.balance column,
 * and the backend update refuses any CHANGED balance
 * (CUSTOMER_BALANCE_EDIT_FORBIDDEN) while its DTO carries no Min(0)
 * on it. A stored negative balance (C-1057 at -50.00, over-collected
 * before F2 closed the hole) is a real book value the form must
 * round-trip, so the EDIT form accepts any stored balance here. The
 * shared create schema keeps its min(0): a human typing an opening
 * balance on a NEW customer still may not open with a negative one. */
const customerEditSchema = customerFormSchema.extend({ balance: z.coerce.number() });

export function CustomerEditorCard({
  customer,
  onSaved,
  onDeleteCustomer,
  deleteLabel,
}: CustomerEditorCardProps) {
  const { t: __t } = useTranslation();
  const tenant = useAuthStore((s) => s.tenant);
  const profile = useCustomerProfile();
  const settingsQuery = useSettingsQuery();
  const verticalGates = resolvePartnerVerticalGates(tenant, settingsQuery.data);
  const importModuleEnabled = verticalGates.showImportFields;
  const showMaritimeFields = verticalGates.showMaritimeFields;
  const showDistributionSection =
    profile.id === 'distribution' ||
    verticalGates.showDistributionFields ||
    hasStoredDistributionMetadata(customer?.metadata as Record<string, any> | undefined);
  const [activeTab, setActiveTab] = useState<CustomerEditorTab>('details');

  useEffect(() => {
    setActiveTab('details');
  }, [customer?.id]);

  const repsQuery = useQuery({
    queryKey: ['delivery-reps'],
    queryFn: deliveryRepsApi.list,
    staleTime: 60000,
    enabled: showDistributionSection,
  });
  const allReps: DeliveryRep[] = useMemo(() => ((repsQuery.data as any) || []) as DeliveryRep[], [repsQuery.data]);

  // INV-VAN-PRICE-LIST-WIRING: the lists offered for assignment.
  const priceListsQuery = useQuery({
    queryKey: ['price-lists'],
    queryFn: priceListsApi.list,
    staleTime: 60000,
  });

  // Ledger-derived current book balance (INV-EDIT-DIALOG-BALANCE-LABEL):
  // the disabled input below shows the stored customers.balance column
  // (the opening balance), which is NOT the current balance. The current
  // book balance lives in the ledger (GET /api/reports/customer-balances,
  // coalesce(sum(customer_ledger.amount), customers.balance, 0)), so fetch
  // it the same useQuery way as the reps above and render it as a separate
  // read-only line. The opening-balance input and its form wiring are
  // deliberately untouched.
  const ledgerBalanceQuery = useQuery({
    queryKey: queryKeys.customerBalances,
    queryFn: customersApi.balances,
    staleTime: 60000,
    enabled: Boolean(customer?.id),
  });
  const ledgerBalanceRow = useMemo(
    () => (ledgerBalanceQuery.data || []).find((row) => String(row.id) === String(customer?.id)),
    [ledgerBalanceQuery.data, customer?.id],
  );
  const ledgerBalance = ledgerBalanceRow ? Number(ledgerBalanceRow.balance || 0) : null;

  const [selectedRepIds, setSelectedRepIds] = useState<number[]>([]);
  const [useRepSpecificSchedules, setUseRepSpecificSchedules] = useState<boolean>(false);
  const [repSchedulesState, setRepSchedulesState] = useState<RepScheduleItem[]>([]);

  const form = useForm<CustomerFormInput, undefined, CustomerFormOutput>({
    resolver: zodResolver(customerEditSchema),
    defaultValues: { name: '', phone: '', address: '', balance: 0, type: 'cash', creditLimit: 0, creditUnlimited: false },
  });

  // INV-CUSTOMER-EDIT-ROUTE-PERSISTS: staged Distribution values for
  // the post-save route-schedule write (set in onSubmit, consumed in
  // the mutation onSuccess below).
  const pendingRouteScheduleRef = useRef<PendingRouteSchedule | null>(null);

  const mutation = useUpdateCustomerMutation(customer?.id ? String(customer.id) : undefined, async () => {
    // INV-CUSTOMER-EDIT-ROUTE-PERSISTS (round 4, package 1): the edit
    // path never ran the route-schedule write the create form runs, so
    // a route/rep set in the routes table (or typed in this form)
    // never came back through the edit save — the form reopened empty.
    // Apply the staged Distribution values once the update succeeds,
    // mirroring CustomerForm's create path. A failed write warns but
    // never undoes the saved customer; the supervisor can still set
    // the route from the routes table. The values are read from the
    // ref (staged in onSubmit), never from the closure, so a
    // re-render between submit and success cannot stale them.
    const pending = pendingRouteScheduleRef.current;
    pendingRouteScheduleRef.current = null;
    if (pending && hasRouteScheduleToApply(pending)) {
      try {
        await deliveryRepsApi.setCustomerRouteSchedule(pending.customerId, {
          route: pending.route,
          assignedRepId: pending.assignedRepId ?? null,
          assignedRepIds: pending.assignedRepIds,
          assignedRepName: pending.assignedRepName,
          visitDays: pending.visitDays,
          locationUrl: pending.locationUrl,
          customerCode: pending.customerCode,
          repSchedules: pending.repSchedules,
        });
      } catch {
        toast.warning('تم حفظ العميل لكن تعذر تطبيق خط السير — حدده من جدول الخطوط');
      }
    }
    onSaved?.();
  });
  useUnsavedChangesGuard(Boolean(customer) && form.formState.isDirty && !mutation.isPending);

  useEffect(() => {
    if (!customer) return;
    const meta: any = customer.metadata || { currency: 'EGP' };

    const visitDays: string[] = Array.isArray(meta.visit_days) && meta.visit_days.length > 0
      ? meta.visit_days
      : (Array.isArray(meta.visitDays) && meta.visitDays.length > 0 ? meta.visitDays : (meta.visit_day ? [meta.visit_day] : []));
    const visitDay = visitDays[0] || meta.visit_day || '';

    // Extract assigned reps (multi or single)
    let assignedIds: number[] = [];
    if (Array.isArray(meta.assigned_rep_ids)) {
      assignedIds = meta.assigned_rep_ids.map((id: any) => Number(id)).filter((id: number) => id > 0);
    } else if (meta.assigned_rep_id) {
      const sId = Number(meta.assigned_rep_id);
      if (sId > 0) assignedIds = [sId];
    }

    const savedSchedules: RepScheduleItem[] = Array.isArray(meta.rep_schedules)
      ? meta.rep_schedules.map((s: any) => ({
          repId: Number(s.repId || s.rep_id),
          repName: s.repName || s.rep_name || '',
          days: Array.isArray(s.days) ? s.days : [],
        }))
      : [];

    setSelectedRepIds(assignedIds);

    if (savedSchedules.length > 0) {
      setUseRepSpecificSchedules(true);
      setRepSchedulesState(savedSchedules);
    } else {
      setUseRepSpecificSchedules(false);
      setRepSchedulesState(
        assignedIds.map((rId) => {
          const repObj = allReps.find((r) => r.id === rId);
          return {
            repId: rId,
            repName: repObj?.name || `مندوب #${rId}`,
            days: [...visitDays],
          };
        }),
      );
    }

    form.reset({
      name: customer.name || '',
      phone: customer.phone || '',
      address: customer.address || '',
      balance: Number(customer.balance || 0),
      type: (['vip', 'credit', 'wholesale', 'half_wholesale', 'cash'].includes(customer.type) ? customer.type : 'cash') as any,
      // INV-VAN-PRICE-LIST-WIRING: reset from the mapped list payload
      // (mapCustomerRow) — without it the form resets to null on every
      // reopen and the next save would detach the list.
      priceListId: (customer as any).priceListId != null ? Number((customer as any).priceListId) : null,
      creditLimit: Number(customer.creditLimit || 0),
      creditUnlimited: Boolean(customer.creditUnlimited),
      metadata: {
        ...meta,
        visit_days: visitDays,
        visit_day: visitDay,
      },
    });
  }, [customer, form, allReps]);

  const toggleRepSelection = (repId: number) => {
    setSelectedRepIds((prev) => {
      const exists = prev.includes(repId);
      const next = exists ? prev.filter((id) => id !== repId) : [...prev, repId];

      // Update repSchedulesState to include/remove
      if (!exists) {
        const repObj = allReps.find((r) => r.id === repId);
        const currentGeneralDays = form.getValues('metadata.visit_days') || [];
        setRepSchedulesState((old) => [
          ...old.filter((s) => s.repId !== repId),
          {
            repId,
            repName: repObj?.name || `مندوب #${repId}`,
            days: currentGeneralDays.length > 0 ? [...currentGeneralDays] : [],
          },
        ]);
      } else {
        setRepSchedulesState((old) => old.filter((s) => s.repId !== repId));
      }

      return next;
    });
  };

  const handleRepDaysChange = (repId: number, days: string[]) => {
    setRepSchedulesState((prev) =>
      prev.map((item) => (item.repId === repId ? { ...item, days } : item)),
    );
  };

  const onSubmit = (values: CustomerFormOutput) => {
    const existingMeta = values.metadata || {};

    let finalVisitDays: string[] = form.getValues('metadata.visit_days') || [];
    let finalRepSchedules: RepScheduleItem[] = [];

    if (useRepSpecificSchedules && selectedRepIds.length > 0) {
      finalRepSchedules = repSchedulesState.filter((s) => selectedRepIds.includes(s.repId));
      const allDaysSet = new Set<string>();
      for (const s of finalRepSchedules) {
        for (const d of s.days) allDaysSet.add(d);
      }
      finalVisitDays = Array.from(allDaysSet);
    }

    const repNames = selectedRepIds.map((id) => {
      const rep = allReps.find((r) => r.id === id);
      return rep ? `${rep.name}${rep.vehicle_plate ? ` (${rep.vehicle_plate})` : ''}` : `مندوب #${id}`;
    });

    const payload: CustomerFormOutput = {
      ...values,
      metadata: {
        ...existingMeta,
        visit_days: finalVisitDays,
        visit_day: finalVisitDays[0] || '',
        assigned_rep_ids: selectedRepIds,
        assigned_rep_id: selectedRepIds.length > 0 ? selectedRepIds[0] : null,
        assigned_rep_names: repNames,
        assigned_rep_name: repNames.join(' ، '),
        rep_schedules: useRepSpecificSchedules ? finalRepSchedules : [],
      },
    };

    // INV-CUSTOMER-EDIT-ROUTE-PERSISTS: stage the Distribution values
    // for the post-save route-schedule write (consumed in the mutation
    // onSuccess). The update payload already carries them in metadata;
    // this is what applies them to the routes table.
    if (customer?.id) {
      const meta = payload.metadata || {};
      const trimmed = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
      pendingRouteScheduleRef.current = {
        customerId: Number(customer.id),
        route: trimmed(meta.route),
        assignedRepId: selectedRepIds.length > 0 ? selectedRepIds[0] : null,
        assignedRepIds: selectedRepIds,
        assignedRepName: repNames.length > 0 ? repNames.join(' ، ') : undefined,
        visitDays: finalVisitDays,
        locationUrl: trimmed(meta.location_url),
        customerCode: trimmed(meta.customer_code),
        district: trimmed(meta.district),
        repSchedules: useRepSpecificSchedules ? finalRepSchedules : [],
      };
    }

    mutation.mutate(payload);
  };

  if (!customer) {
    return <div className="muted">{__t('customers.customer_editor_card.s0', "اختر عميلًا من الجدول لعرض نموذج التعديل.")}</div>;
  }

  const displayBalance = ledgerBalance ?? Number(customer.balance || 0);
  const balanceBadge = ledgerBalanceQuery.isPending
    ? { bg: '#f8fafc', border: '#e2e8f0', color: '#64748b', text: 'الرصيد: —' }
    : displayBalance > 0
      ? { bg: '#fef2f2', border: '#fecaca', color: '#b91c1c', text: `مديونية: ${formatCurrency(displayBalance)}` }
      : displayBalance < 0
        ? { bg: '#f0f9ff', border: '#bae6fd', color: '#0369a1', text: `رصيد دائن: ${formatCurrency(Math.abs(displayBalance))}` }
        : { bg: '#f0fdf4', border: '#bbf7d0', color: '#15803d', text: `الرصيد: ${formatCurrency(0)}` };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%' }} dir="rtl">
      {/* Unified Header Bar (Harmonized 1-to-1 with SupplierEditorCard) */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
          padding: '7px 10px',
          borderRadius: '10px',
          border: '1px solid #e2e8f0',
          background: '#f8fafc',
        }}
      >
        <div role="tablist" aria-label="أقسام بطاقة العميل" style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'details'}
            style={resolveCustomerTabStyle(activeTab === 'details')}
            onClick={() => setActiveTab('details')}
          >
            <UsersIcon size={14} />
            <span>البيانات الأساسية والائتمان</span>
          </button>
          {showDistributionSection && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'distribution'}
              style={resolveCustomerTabStyle(activeTab === 'distribution')}
              onClick={() => setActiveTab('distribution')}
            >
              <MapPinIcon size={14} />
              <span>التوزيع وخط السير</span>
            </button>
          )}
          {showMaritimeFields && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'freight'}
              style={resolveCustomerTabStyle(activeTab === 'freight')}
              onClick={() => setActiveTab('freight')}
            >
              <LockIcon size={14} />
              <span>بوابة الشحن</span>
            </button>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span
            style={{
              padding: '4px 10px',
              borderRadius: '999px',
              background: balanceBadge.bg,
              border: `1px solid ${balanceBadge.border}`,
              color: balanceBadge.color,
              fontSize: '11.5px',
              fontWeight: 700,
              whiteSpace: 'nowrap',
            }}
          >
            {balanceBadge.text}
          </span>
          <Button
            type="button"
            variant="primary"
            onClick={() => openQuickPartyDialog({ tab: 'customers', partyId: String(customer.id) })}
            style={{ minHeight: '34px', height: '34px', padding: '0 12px', fontSize: '12px', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '5px' }}
          >
            <CreditCardIcon size={13} />
            <span>تحصيل سريع</span>
          </Button>
        </div>
      </div>

      {/* Fixed-Height Tab Pane with Pinned Footer */}
      <form
        onSubmit={form.handleSubmit(onSubmit)}
        style={{
          display: activeTab === 'freight' ? 'none' : 'flex',
          flexDirection: 'column',
          gap: '8px',
          height: 'min(480px, 65vh)',
          minHeight: '410px',
          overflow: 'hidden',
        }}
      >
        <div
          className="thin-scrollbar"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overflowX: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
            paddingInlineEnd: '2px',
          }}
        >
          <DraftStateNotice
            visible={form.formState.isDirty && !mutation.isPending}
            title={__t('customers.customer_editor_card.s1', "تعديلات الحساب الحالية غير محفوظة")}
            hint={__t('customers.customer_editor_card.s2', "احفظ التغييرات أو أعد تعيين القيم قبل الانتقال إلى حساب آخر.")}
          />

          {/* TAB 1: Basic Identity + Financial & Credit Limits */}
          <div style={{ display: activeTab === 'details' ? 'flex' : 'none', flexDirection: 'column', gap: '10px' }}>
            <div className="supplier-modal-section-card">
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', marginBottom: '8px' }}>
                <span style={{ width: '3px', height: '13px', backgroundColor: '#170e5e', borderRadius: '2px', display: 'inline-block' }} />
                <strong style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>
                  {profile.id === 'distribution' ? __t('customers.customer_editor_card.s3', "بيانات المحل والاتصال") : 'بيانات الهوية والتواصل'}
                </strong>
              </div>

              <div className="supplier-modal-fields-3col">
                <Field label={profile.nameLabel} error={form.formState.errors.name?.message} className="supplier-modal-span-2">
                  <input
                    {...form.register('name')}
                    disabled={mutation.isPending}
                    placeholder={profile.namePlaceholder}
                    style={{ height: '35px', fontSize: '13px', fontWeight: 700 }}
                  />
                </Field>
                <Field label={profile.phoneLabel} error={form.formState.errors.phone?.message}>
                  <input
                    type="tel"
                    {...form.register('phone')}
                    disabled={mutation.isPending}
                    placeholder={profile.phonePlaceholder}
                    style={{ height: '35px', fontSize: '13px' }}
                  />
                </Field>
                <Field label={profile.typeLabel}>
                  <Controller
                    name="type"
                    control={form.control}
                    render={({ field }) => (
                      <CustomSelect
                        value={field.value}
                        onChange={field.onChange}
                        disabled={mutation.isPending}
                        options={profile.types.map((t) => ({ value: t.value, label: t.label }))}
                        style={{ height: '35px', fontSize: '12.5px' }}
                      />
                    )}
                  />
                </Field>
                <Field label={__t('customers.customer_editor_card.s47', "قائمة الأسعار")}>
                  <Controller
                    name="priceListId"
                    control={form.control}
                    render={({ field }) => (
                      <CustomSelect
                        value={field.value ?? ''}
                        onChange={(v) => field.onChange(v === '' ? null : Number(v))}
                        disabled={mutation.isPending}
                        options={[
                          { value: '', label: __t('customers.customer_editor_card.s48', "بدون قائمة (السعر الأساسي)") },
                          ...(priceListsQuery.data || []).map((l) => ({
                            value: String(l.id),
                            label: l.is_active ? l.name : `${l.name} (${__t('customers.customer_editor_card.s49', "غير مفعّلة")})`,
                          })),
                        ]}
                        style={{ height: '35px', fontSize: '12.5px' }}
                      />
                    )}
                  />
                </Field>
                <Field label={profile.addressLabel}>
                  <input
                    {...form.register('address')}
                    disabled={mutation.isPending}
                    placeholder={profile.addressPlaceholder}
                    style={{ height: '35px', fontSize: '13px' }}
                  />
                </Field>
              </div>
            </div>

            <div className="supplier-modal-section-card supplier-modal-section-card--subtle">
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', marginBottom: '8px' }}>
                <span style={{ width: '3px', height: '13px', backgroundColor: '#170e5e', borderRadius: '2px', display: 'inline-block' }} />
                <strong style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>
                  {__t('customers.customer_editor_card.s4', "السياسة المالية وحدود الائتمان")}
                </strong>
              </div>

              <div className="supplier-modal-fields-3col">
                <Field
                  label={`${profile.balanceLabel} (${getGlobalCurrencySymbol()})`}
                  hint={__t('customers.customer_editor_card.s5', "الرصيد الدفتري الحالي")}
                  error={form.formState.errors.balance?.message}
                >
                  <input
                    inputMode="decimal"
                    type="number"
                    step="0.01"
                    {...form.register('balance')}
                    disabled={true}
                    style={{ height: '35px', fontSize: '13px', fontWeight: 800, backgroundColor: '#e2e8f0', color: Number(customer.balance || 0) > 0 ? '#b91c1c' : '#0f172a' }}
                  />
                  <div
                    data-testid="ledger-current-balance"
                    style={{ marginTop: '4px', fontSize: '11.5px', fontWeight: 700, color: '#0f172a', lineHeight: 1.4 }}
                  >
                    {ledgerBalanceQuery.isPending ? (
                      <span style={{ color: '#64748b' }}>
                        {__t('customers.customer_editor_card.s43', "جارٍ تحميل الرصيد الدفتري الحالي…")}
                      </span>
                    ) : ledgerBalanceQuery.isError ? (
                      <span style={{ color: '#b91c1c' }}>
                        {__t('customers.customer_editor_card.s44', "تعذّر تحميل الرصيد الدفتري الحالي من كشف الحساب — أعد فتح البطاقة وحاول مجددًا.")}
                      </span>
                    ) : (
                      <span>
                        {__t('customers.customer_editor_card.s45', "الرصيد الدفتري الحالي:")}{' '}
                        {ledgerBalance === null
                          ? '—'
                          : `${ledgerBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })} ${getGlobalCurrencySymbol()}`}
                      </span>
                    )}
                  </div>
                </Field>

                <Field
                  label={`${profile.creditLimitLabel} (${getGlobalCurrencySymbol()})`}
                  hint={profile.creditLimitHint}
                  error={form.formState.errors.creditLimit?.message}
                >
                  <input
                    inputMode="decimal"
                    type="number"
                    step="0.01"
                    {...form.register('creditLimit')}
                    disabled={mutation.isPending}
                    placeholder="0.00"
                    style={{ height: '35px', fontSize: '13px', fontWeight: 700 }}
                  />
                </Field>

                <Field label={__t('customers.customer_editor_card.s60', "ائتمان غير محدود (بدون سقف)")} hint={__t('customers.customer_editor_card.s61', "بدون تفعيلها: سقف صفر يعني لا ائتمان")}>
                  <div style={{ display: 'flex', alignItems: 'center', height: '35px' }}>
                    <input type="checkbox" {...form.register('creditUnlimited')} disabled={mutation.isPending} style={{ width: '18px', height: '18px', accentColor: '#170e5e' }} />
                  </div>
                </Field>
              </div>

              {(customer.repBalances && customer.repBalances.length > 0) || (customer.unassignedBalance ?? 0) > 0 ? (
                <div
                  style={{
                    marginTop: '10px',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    backgroundColor: '#fff7ed',
                    border: '1px solid #fed7aa',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
                    <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#9a3412' }}>
                      {__t('customers.customer_editor_card.s6', "مديونية المحل لكل مندوب (نظام عزل الحسابات المستقلة):")}
                    </span>
                    <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#dc2626' }}>
                      {__t('customers.customer_editor_card.s7', "الإجمالي:")} {Number(customer.balance || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} {getGlobalCurrencySymbol()}
                    </span>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                    {(customer.repBalances || []).map((rb) => (
                      <div
                        key={rb.repId}
                        style={{
                          backgroundColor: '#ffffff',
                          border: '1px solid #fed7aa',
                          borderRadius: '6px',
                          padding: '3px 8px',
                          fontSize: '11px',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '5px',
                        }}
                      >
                        <span style={{ fontWeight: 700, color: '#1e293b' }}>{rb.repName}:</span>
                        <span style={{ fontWeight: 800, color: rb.balance > 0 ? '#b91c1c' : '#15803d' }}>
                          {rb.balance.toLocaleString('en-US', { minimumFractionDigits: 2 })} {getGlobalCurrencySymbol()}
                        </span>
                      </div>
                    ))}
                    {(customer.unassignedBalance ?? 0) > 0 && (
                      <div
                        style={{
                          backgroundColor: '#f8fafc',
                          border: '1px solid #cbd5e1',
                          borderRadius: '6px',
                          padding: '3px 8px',
                          fontSize: '11px',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '5px',
                        }}
                      >
                        <span style={{ fontWeight: 700, color: '#475569' }}>{__t('customers.customer_editor_card.s46', "مباشر/إدارة:")}</span>
                        <span style={{ fontWeight: 800, color: '#475569' }}>
                          {(customer.unassignedBalance || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} {getGlobalCurrencySymbol()}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ) : null}
            </div>

            {importModuleEnabled && (
              <div className="supplier-modal-section-card supplier-modal-section-card--subtle">
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px', marginBottom: '8px' }}>
                  <span style={{ width: '3px', height: '13px', backgroundColor: '#170e5e', borderRadius: '2px', display: 'inline-block' }} />
                  <strong style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>
                    {__t('customers.customer_editor_card.s33', "إعدادات الاستيراد")}
                  </strong>
                </div>
                <Field label={__t('customers.customer_editor_card.s34', "عملة الحساب")}>
                  <Controller
                    name="metadata.currency"
                    control={form.control}
                    render={({ field }) => (
                      <CustomSelect
                        value={field.value}
                        onChange={field.onChange}
                        disabled={mutation.isPending}
                        options={[
                          { value: 'EGP', label: __t('customers.customer_editor_card.s35', "جنيه مصري") },
                          { value: 'USD', label: __t('customers.customer_editor_card.s36', "دولار أمريكي") },
                        ]}
                      />
                    )}
                  />
                </Field>
              </div>
            )}
          </div>

          {/* TAB 2: Distribution & Route Schedule (strictly gated; kept mounted when active for form state) */}
          {showDistributionSection && (
            <CustomerDistributionScheduleTab
              visible={activeTab === 'distribution'}
              form={form}
              disabled={mutation.isPending}
              allReps={allReps}
              selectedRepIds={selectedRepIds}
              useRepSpecificSchedules={useRepSpecificSchedules}
              repSchedulesState={repSchedulesState}
              onToggleRep={toggleRepSelection}
              onSetUseRepSpecificSchedules={setUseRepSpecificSchedules}
              onInitRepSpecificSchedules={() => {
                setUseRepSpecificSchedules(true);
                setRepSchedulesState((old) => {
                  const existingMap = new Map(old.map((s) => [s.repId, s]));
                  const currentGeneral = form.getValues('metadata.visit_days') || [];
                  return selectedRepIds.map((id) => {
                    const existing = existingMap.get(id);
                    if (existing) return existing;
                    const repObj = allReps.find((r) => r.id === id);
                    return {
                      repId: id,
                      repName: repObj?.name || `مندوب #${id}`,
                      days: [...currentGeneral],
                    };
                  });
                });
              }}
              onRepDaysChange={handleRepDaysChange}
            />
          )}

          <MutationFeedback
            isError={mutation.isError}
            isSuccess={mutation.isSuccess}
            error={mutation.error}
            errorFallback={__t('customers.customer_editor_card.s37', "تعذر تحديث البيانات")}
            successText={showDistributionSection ? __t('customers.customer_editor_card.s38', "تم حفظ وتحديث بيانات المحل وخط السير بنجاح.") : 'تم حفظ وتحديث بيانات الحساب بنجاح.'}
          />
        </div>

        {/* Pinned Footer Bar — matches SupplierEditorCard 1-to-1 */}
        <div
          style={{
            flexShrink: 0,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            paddingTop: '10px',
            borderTop: '1px solid #e2e8f0',
            background: '#ffffff',
            flexWrap: 'wrap',
            gap: '8px',
          }}
        >
          <div>
            {onDeleteCustomer && (
              <Button
                type="button"
                variant="danger"
                onClick={onDeleteCustomer}
                disabled={mutation.isPending}
                style={{
                  minHeight: '34px',
                  height: '34px',
                  fontSize: '12px',
                  padding: '0 12px',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <TrashIcon size={13} />
                <span>{deleteLabel || __t('customers.customer_editor_card.s39', "حذف هذا العميل")}</span>
              </Button>
            )}
          </div>

          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <Button
              type="button"
              variant="secondary"
              onClick={() => form.reset()}
              disabled={mutation.isPending}
              style={{ minHeight: '34px', height: '34px', padding: '0 14px', fontSize: '12.5px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              <RotateCcwIcon size={13} />
              <span>{__t('customers.customer_editor_card.s40', "إعادة القيم")}</span>
            </Button>

            <SubmitButton
              type="submit"
              isPending={mutation.isPending}
              idleText={showDistributionSection ? __t('customers.customer_editor_card.s41', "حفظ تعديلات المحل وخط السير") : profile.submitEditText}
              pendingText={__t('customers.customer_editor_card.s42', "جارٍ الحفظ والتحديث...")}
              style={{
                minHeight: '34px',
                height: '34px',
                padding: '0 20px',
                fontSize: '13px',
                fontWeight: 700,
              }}
            />
          </div>
        </div>
      </form>

      {/* TAB 3: Freight Portal PIN — strictly gated to Maritime Freight vertical */}
      {showMaritimeFields && activeTab === 'freight' && (
        <div style={{ height: 'min(480px, 65vh)', minHeight: '410px', overflowY: 'auto' }}>
          <FreightPortalPinCard customerId={String(customer.id)} />
        </div>
      )}
    </div>
  );
}
