const PALETTE = [
  { bg: '#e0e7ff', fg: '#3730a3', dot: '#4f46e5' },
  { bg: '#dcfce7', fg: '#166534', dot: '#16a34a' },
  { bg: '#ffedd5', fg: '#9a3412', dot: '#ea580c' },
  { bg: '#fce7f3', fg: '#9d174d', dot: '#db2777' },
  { bg: '#cffafe', fg: '#155e75', dot: '#0891b2' },
  { bg: '#fef9c3', fg: '#854d0e', dot: '#ca8a04' },
  { bg: '#ede9fe', fg: '#5b21b6', dot: '#7c3aed' },
  { bg: '#fee2e2', fg: '#991b1b', dot: '#dc2626' },
];
export function vanRepColor(repIdOrName: number | string | null | undefined) {
  const key = String(repIdOrName ?? '');
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}
