import { useEffect, useState } from 'react';
import { PriceStockCheckerModal } from '@/shared/components/PriceStockCheckerModal';
import { useHasAnyPermission } from '@/shared/hooks/use-permission';
import { useAuthStore } from '@/stores/auth-store';

/**
 * Global keyboard shortcut host for Price & Stock Quick Checker (Ctrl + Alt + P).
 * Works from any screen in the ERP for users with sales, products, or inventory access.
 */
export function GlobalPriceCheckerShortcut() {
  const [isOpen, setIsOpen] = useState(false);
  const currentUser = useAuthStore((state) => state.user);
  const hasPermission = useHasAnyPermission(['sales', 'products', 'inventory']);
  const isAdmin = currentUser?.role === 'admin' || currentUser?.role === 'super_admin';
  const canUse = Boolean(currentUser && (isAdmin || hasPermission));

  useEffect(() => {
    if (!canUse) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.ctrlKey
        && event.altKey
        && !event.shiftKey
        && !event.metaKey
        && (event.code === 'KeyP' || event.key.toLowerCase() === 'p' || event.key === 'ح')
      ) {
        event.preventDefault();
        setIsOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [canUse]);

  if (!canUse || !isOpen) return null;

  return (
    <PriceStockCheckerModal
      isOpen={isOpen}
      onClose={() => setIsOpen(false)}
    />
  );
}
