import { useEffect, useRef } from 'react';
import { useBlocker } from 'react-router-dom';
import { systemConfirm } from '@/shared/components/system-alert';

// While counted data is unsaved, leaving the stock-count section
// requires confirmation, and closing/reloading the browser warns.
// Confirming the leave keeps the persisted draft, so returning
// restores the count instead of starting empty.
export function useStockCountLeaveProtection(enabled: boolean, dirty: boolean) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      enabled && dirty && currentLocation.pathname !== nextLocation.pathname,
  );
  const confirmingRef = useRef(false);

  useEffect(() => {
    if (blocker.state !== 'blocked' || confirmingRef.current) return;
    confirmingRef.current = true;
    void systemConfirm({
      title: 'ترك شاشة الجرد',
      message: 'توجد كميات معدودة غير محفوظة. ستبقى محفوظة محلياً عند الخروج لتجدها عند عودتك لشاشة الجرد. هل ترغب في الخروج؟',
      confirmText: 'نعم، خروج',
      cancelText: 'البقاء في الجرد',
      variant: 'warning',
    }).then((confirmed) => {
      confirmingRef.current = false;
      if (confirmed) blocker.proceed();
      else blocker.reset();
    });
  }, [blocker]);

  useEffect(() => {
    if (!enabled || !dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [enabled, dirty]);
}

export async function confirmLeaveStockCount(dirty: boolean): Promise<boolean> {
  if (!dirty) return true;
  return systemConfirm({
    title: 'ترك شاشة الجرد',
    message: 'توجد كميات معدودة غير محفوظة. ستبقى محفوظة محلياً عند الخروج لتجدها عند عودتك لشاشة الجرد. هل ترغب في الخروج؟',
    confirmText: 'نعم، خروج',
    cancelText: 'البقاء في الجرد',
    variant: 'warning',
  });
}
