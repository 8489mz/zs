import { useMemo, useState } from 'react';
import { activationApi } from '@/shared/api/activation';
import { getErrorMessage } from '@/lib/errors';
import { toast } from '@/shared/components/system-alert';
import { useAuthStore } from '@/stores/auth-store';

export function useActivationPageController() {
  const status = useAuthStore((state) => state.activationStatus);
  const setAppGate = useAuthStore((state) => state.setAppGate);
  const [activationCode, setActivationCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestCode = status?.requestCode || status?.machineId || '';
  const machineId = status?.machineId || '';
  const componentCount = status?.componentCount ?? 0;
  const clockRolledBack = status?.clockRolledBack === true;
  const copyLabel = useMemo(() => {
    if (!requestCode) return 'لا يوجد رمز جهاز';
    return copied ? 'تم النسخ' : 'نسخ رمز الجهاز';
  }, [copied, requestCode]);

  async function handleActivate() {
    if (!activationCode.trim()) {
      setError('أدخل كود التفعيل أولًا.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const response = await activationApi.activate(activationCode.trim());
      toast.success('تم تفعيل البرنامج بنجاح');
      if (response.setupRequired) setAppGate('setup', response);
      else setAppGate('login', response);
    } catch (err) {
      setError(getErrorMessage(err, 'تعذر تفعيل البرنامج. تحقق من الكود ثم أعد المحاولة.'));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCopyMachineId() {
    if (!requestCode) return;
    try {
      await navigator.clipboard?.writeText(requestCode);
      setCopied(true);
      toast.success('تم نسخ رمز الجهاز إلى الحافظة');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('تعذر نسخ رمز الجهاز، انسخه يدوياً من الخانة.');
    }
  }

  return {
    activationCode,
    setActivationCode,
    clockRolledBack,
    componentCount,
    copied,
    copyLabel,
    error,
    handleActivate,
    handleCopyMachineId,
    machineId,
    requestCode,
    submitting,
  };
}
