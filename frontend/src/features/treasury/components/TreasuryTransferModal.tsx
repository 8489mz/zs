import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { invalidateDashboardOverview, invalidateTreasuryDomain } from '@/app/query-invalidation';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Field } from '@/shared/ui/field';
import { CustomSelect } from '@/shared/ui/custom-select';
import { Button } from '@/shared/ui/button';
import { SubmitButton } from '@/shared/components/submit-button';
import { AlertTriangleIcon, BuildingIcon, RefreshCwIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { formatCurrency } from '@/lib/format';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { currencyMoneyDigits, roundMoneyValue } from '@/shared/utils/money';
import {
  treasuryApi,
  type TreasuryCashBankAccount,
} from '@/features/treasury/api/treasury.api';
import {
  acquireTreasuryTransferAttempt,
  mayReleaseTreasuryTransferAttempt,
  type TreasuryTransferAttempt,
} from '@/features/treasury/lib/treasury-transfer-request-key';

interface TreasuryTransferModalProps {
  open: boolean;
  onClose: () => void;
}

function formatAccountLabel(account: TreasuryCashBankAccount): string {
  const name = account.nameAr || account.nameEn || account.code;
  return `${account.code} — ${name} (المتاح: ${formatCurrency(Number(account.balance || 0))})`;
}

function resolveTransferErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return 'تعذر تنفيذ التحويل بين الحسابات النقدية، حاول مرة أخرى.';
}

export function TreasuryTransferModal({ open, onClose }: TreasuryTransferModalProps) {
  const queryClient = useQueryClient();
  const attemptRef = useRef<TreasuryTransferAttempt | null>(null);
  const [fromAccountId, setFromAccountId] = useState('');
  const [toAccountId, setToAccountId] = useState('');
  const [amountInput, setAmountInput] = useState('');
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const accountsQuery = useQuery({
    queryKey: ['treasury-cash-bank-accounts'],
    queryFn: () => treasuryApi.listCashBankAccounts(),
    enabled: open,
    staleTime: 10_000,
  });

  const accounts = useMemo(() => accountsQuery.data ?? [], [accountsQuery.data]);

  useEffect(() => {
    if (!open) {
      setFormError(null);
      return;
    }
    if (!accounts.length) return;
    setFromAccountId((current) => {
      if (current && accounts.some((a) => String(a.id) === current)) return current;
      const drawer1110 = accounts.find((a) => a.code === '1110' && Number(a.balance || 0) > 0);
      const firstPositive = accounts.find((a) => Number(a.balance || 0) > 0);
      return String((drawer1110 || firstPositive || accounts[0]).id);
    });
  }, [open, accounts]);

  useEffect(() => {
    if (!open || !accounts.length || !fromAccountId) return;
    setToAccountId((current) => {
      if (current && current !== fromAccountId && accounts.some((a) => String(a.id) === current)) {
        return current;
      }
      const safe1111 = accounts.find((a) => a.code === '1111' && String(a.id) !== fromAccountId);
      const other = accounts.find((a) => String(a.id) !== fromAccountId);
      return safe1111 ? String(safe1111.id) : other ? String(other.id) : '';
    });
  }, [open, accounts, fromAccountId]);

  const sourceAccount = useMemo(
    () => accounts.find((a) => String(a.id) === fromAccountId) || null,
    [accounts, fromAccountId],
  );
  const destinationAccount = useMemo(
    () => accounts.find((a) => String(a.id) === toAccountId) || null,
    [accounts, toAccountId],
  );

  const bookDigits = currencyMoneyDigits(getGlobalSystemCurrency());
  const sourceBalance = roundMoneyValue(Number(sourceAccount?.balance || 0), bookDigits);
  const parsedAmount = Number(amountInput || 0);
  const isAmountValid = Number.isFinite(parsedAmount) && parsedAmount > 0;
  const exceedsBalance = isAmountValid && sourceAccount !== null && parsedAmount > sourceBalance + 0.0001;
  const sameAccount = Boolean(fromAccountId && toAccountId && fromAccountId === toAccountId);

  const transferMutation = useMutation({
    mutationFn: () => {
      const normalized = {
        fromAccountId: Number(fromAccountId),
        toAccountId: Number(toAccountId),
        amount: roundMoneyValue(parsedAmount, bookDigits),
        note: note.trim() || undefined,
      };
      const attempt = acquireTreasuryTransferAttempt(attemptRef.current, normalized);
      attemptRef.current = attempt;
      return treasuryApi.createTransfer({
        ...normalized,
        requestKey: attempt.requestKey,
      });
    },
    onSuccess: async () => {
      attemptRef.current = null;
      setFormError(null);
      setAmountInput('');
      setNote('');
      await Promise.all([
        invalidateTreasuryDomain(queryClient),
        invalidateDashboardOverview(queryClient),
        queryClient.invalidateQueries({ queryKey: ['treasury-cash-bank-accounts'] }),
        queryClient.invalidateQueries({ queryKey: ['accounting-accounts'] }),
      ]);
      toast.success('تم تنفيذ التحويل بين الحسابات وتسجيل القيد المحاسبي بنجاح.');
      onClose();
    },
    onError: (error: unknown) => {
      if (mayReleaseTreasuryTransferAttempt(error)) {
        attemptRef.current = null;
      }
      const message = resolveTransferErrorMessage(error);
      setFormError(message);
      toast.error(message);
    },
  });

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    if (!fromAccountId || !toAccountId) {
      setFormError('اختر الحساب المحوَّل منه والحساب المستقبِل.');
      return;
    }
    if (sameAccount) {
      setFormError('يجب اختيار حسابين مختلفين لإتمام التحويل.');
      return;
    }
    if (!isAmountValid) {
      setFormError('أدخل مبلغ تحويل صحيحاً أكبر من صفر.');
      return;
    }
    if (exceedsBalance) {
      setFormError(
        `المبلغ المطلوب (${formatCurrency(parsedAmount)}) يتجاوز الرصيد المتاح في الحساب المحوَّل منه (${formatCurrency(sourceBalance)}).`,
      );
      return;
    }
    transferMutation.mutate();
  };

  const fromOptions = useMemo(
    () => accounts.map((a) => ({ value: String(a.id), label: formatAccountLabel(a) })),
    [accounts],
  );

  const toOptions = useMemo(
    () =>
      accounts
        .filter((a) => String(a.id) !== fromAccountId)
        .map((a) => ({ value: String(a.id), label: formatAccountLabel(a) })),
    [accounts, fromAccountId],
  );

  const canSubmit =
    !transferMutation.isPending &&
    !accountsQuery.isLoading &&
    accounts.length >= 2 &&
    Boolean(fromAccountId && toAccountId) &&
    !sameAccount &&
    isAmountValid &&
    !exceedsBalance;

  return (
    <StandardDialog
      open={open}
      onClose={() => {
        if (!transferMutation.isPending) onClose();
      }}
      title="تحويل بين الخزائن والحسابات النقدية"
      subtitle="نقل آمن للأرصدة بين درج النقدية (1110) والخزينة الآمنة (1111) أو الحسابات البنكية بقيد رسمي متوازن."
      width="min(660px, 95vw)"
      compact
      footerActions={
        <>
          <Button
            type="button"
            variant="secondary"
            onClick={onClose}
            disabled={transferMutation.isPending}
          >
            إلغاء
          </Button>
          <SubmitButton
            type="submit"
            form="treasury-account-transfer-form"
            idleText="تأكيد التحويل"
            pendingText="جاري التحويل..."
            isPending={transferMutation.isPending}
            disabled={!canSubmit}
          />
        </>
      }
    >
      <form
        id="treasury-account-transfer-form"
        onSubmit={handleSubmit}
        style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}
      >
        <div
          style={{
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            borderRadius: '10px',
            padding: '10px 12px',
            display: 'flex',
            alignItems: 'flex-start',
            gap: '9px',
            fontSize: '12.5px',
            lineHeight: 1.5,
            color: '#334155',
          }}
        >
          <BuildingIcon size={16} color="#170e5e" style={{ flexShrink: 0, marginTop: '2px' }} />
          <div>
            قيد نقل أصل إلى أصل فقط (مدين الحساب المستلم / دائن الحساب المحوَّل منه) — لا يؤثر على المبيعات أو الأرباح أو
            الورديات، ومناسب لترحيل رصيد الأيام السابقة من <strong>1110</strong> إلى <strong>الخزينة الآمنة 1111</strong> أو
            لإيداعات البنوك.
          </div>
        </div>

        {accountsQuery.isError ? (
          <div
            role="alert"
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '10px',
              padding: '10px 12px',
              fontSize: '12.5px',
              color: '#991b1b',
            }}
          >
            تعذر تحميل الحسابات النقدية والبنكية. تأكد من امتلاك صلاحية الحسابات ثم أعد المحاولة.
          </div>
        ) : null}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
          <Field
            label="من حساب (المصدر)"
            hint={
              sourceAccount
                ? `الرصيد المرحّل المتاح: ${formatCurrency(sourceBalance)}`
                : undefined
            }
          >
            <CustomSelect
              value={fromAccountId}
              onChange={(value) => {
                setFromAccountId(value);
                setFormError(null);
              }}
              disabled={accountsQuery.isLoading || transferMutation.isPending}
              options={fromOptions}
              placeholder={accountsQuery.isLoading ? 'جاري تحميل الحسابات...' : 'اختر الحساب المحوَّل منه'}
            />
          </Field>

          <Field
            label="إلى حساب (المستقبِل)"
            hint={
              destinationAccount
                ? `الرصيد الحالي: ${formatCurrency(Number(destinationAccount.balance || 0))}`
                : undefined
            }
          >
            <CustomSelect
              value={toAccountId}
              onChange={(value) => {
                setToAccountId(value);
                setFormError(null);
              }}
              disabled={accountsQuery.isLoading || transferMutation.isPending || !fromAccountId}
              options={toOptions}
              placeholder={accountsQuery.isLoading ? 'جاري تحميل الحسابات...' : 'اختر الحساب المستقبِل'}
            />
          </Field>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.35fr', gap: '12px', alignItems: 'end' }}>
          <Field label="المبلغ المراد تحويله">
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input inputMode="decimal"
                type="number"
                min="0.01"
                step="0.01"
                placeholder="0.00"
                value={amountInput}
                onChange={(e) => {
                  setAmountInput(e.target.value);
                  setFormError(null);
                }}
                disabled={transferMutation.isPending}
                style={{ flex: 1, minWidth: 0 }}
              />
              {sourceBalance > 0 ? (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={transferMutation.isPending}
                  onClick={() => {
                    setAmountInput(String(sourceBalance));
                    setFormError(null);
                  }}
                  style={{ whiteSpace: 'nowrap', fontSize: '12px', padding: '0 10px', height: '36px' }}
                >
                  كامل المتاح
                </Button>
              ) : null}
            </div>
          </Field>

          <Field label="البيان / سبب التحويل (اختياري)">
            <input
              type="text"
              maxLength={250}
              placeholder="مثال: ترحيل رصيد الأيام السابقة إلى الخزينة الآمنة"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              disabled={transferMutation.isPending}
            />
          </Field>
        </div>

        {exceedsBalance ? (
          <div
            role="alert"
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '8px',
              padding: '8px 12px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              fontSize: '12.5px',
              color: '#991b1b',
            }}
          >
            <AlertTriangleIcon size={15} color="#dc2626" style={{ flexShrink: 0 }} />
            <span>
              المبلغ المطلوب يتجاوز الرصيد المتاح في الحساب المحوَّل منه ({formatCurrency(sourceBalance)}).
            </span>
          </div>
        ) : formError ? (
          <div
            role="alert"
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '8px',
              padding: '8px 12px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              fontSize: '12.5px',
              color: '#991b1b',
            }}
          >
            <AlertTriangleIcon size={15} color="#dc2626" style={{ flexShrink: 0 }} />
            <span>{formError}</span>
          </div>
        ) : null}

        {sourceAccount && destinationAccount && isAmountValid && !exceedsBalance && !sameAccount ? (
          <div
            style={{
              background: '#f0fdf4',
              border: '1px solid #bbf7d0',
              borderRadius: '8px',
              padding: '8px 12px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              fontSize: '12.5px',
              color: '#166534',
              fontWeight: 600,
            }}
          >
            <RefreshCwIcon size={14} color="#16a34a" style={{ flexShrink: 0 }} />
            <span>
              سيتم تحويل {formatCurrency(parsedAmount)} من «{sourceAccount.nameAr || sourceAccount.code}» إلى «
              {destinationAccount.nameAr || destinationAccount.code}».
            </span>
          </div>
        ) : null}
      </form>
    </StandardDialog>
  );
}
