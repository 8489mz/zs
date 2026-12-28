export interface TransferStatusMeta {
  label: string;
  bg: string;
  color: string;
  border: string;
}

export function getTransferStatusMeta(status?: string | null): TransferStatusMeta {
  const normalized = String(status || '').trim().toLowerCase();
  if (normalized === 'received' || normalized === 'completed') {
    return {
      label: 'مستلم',
      bg: '#dcfce7',
      color: '#166534',
      border: '#86efac',
    };
  }
  if (normalized === 'sent' || normalized === 'in_transit') {
    return {
      label: 'مرسل / قيد الاستلام',
      bg: '#eff6ff',
      color: '#1d4ed8',
      border: '#bfdbfe',
    };
  }
  if (normalized === 'pending') {
    return {
      label: 'قيد الانتظار',
      bg: '#fef3c7',
      color: '#b45309',
      border: '#fcd34d',
    };
  }
  if (normalized === 'cancelled' || normalized === 'canceled') {
    return {
      label: 'ملغي',
      bg: '#fee2e2',
      color: '#991b1b',
      border: '#fca5a5',
    };
  }
  if (normalized === 'draft') {
    return {
      label: 'مسودة',
      bg: '#f1f5f9',
      color: '#475569',
      border: '#cbd5e1',
    };
  }
  return {
    label: status || '—',
    bg: '#f1f5f9',
    color: '#475569',
    border: '#cbd5e1',
  };
}
