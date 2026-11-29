export function buildRange(days: number) {
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  const start = new Date();
  start.setDate(start.getDate() - days);
  start.setHours(0, 0, 0, 0);
  return { from: start.toISOString(), to: end.toISOString() };
}

export function buildTodayRange() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  return { from: start.toISOString(), to: end.toISOString() };
}

export function toDateInputValue(value: string) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function toTimeInputValue(value: string, fallback: '00:00' | '23:59' = '00:00'): string {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

export function combineDateAndTimeIso(
  dateStr: string,
  timeStr: string,
  boundary: 'start' | 'end',
): string {
  if (!dateStr) return '';
  const dateParts = dateStr.split('-').map(Number);
  if (dateParts.length < 3 || dateParts.some((n) => !Number.isFinite(n))) return '';
  const [year, month, day] = dateParts;

  const fallbackHour = boundary === 'end' ? 23 : 0;
  const fallbackMinute = boundary === 'end' ? 59 : 0;
  const timeParts = (timeStr || '').split(':').map(Number);
  const hasValidTime =
    timeParts.length >= 2 &&
    Number.isFinite(timeParts[0]) &&
    Number.isFinite(timeParts[1]) &&
    timeParts[0] >= 0 &&
    timeParts[0] <= 23 &&
    timeParts[1] >= 0 &&
    timeParts[1] <= 59;
  const hours = hasValidTime ? timeParts[0] : fallbackHour;
  const minutes = hasValidTime ? timeParts[1] : fallbackMinute;
  const seconds = boundary === 'end' ? 59 : 0;
  const ms = boundary === 'end' ? 999 : 0;

  const date = new Date(year, month - 1, day, hours, minutes, seconds, ms);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

export function isCustomTimeRange(from: string, to: string): boolean {
  if (!from || !to) return false;
  return toTimeInputValue(from, '00:00') !== '00:00' || toTimeInputValue(to, '23:59') !== '23:59';
}

export function formatRangeDisplay(from: string, to: string): string {
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return '';
  if (isCustomTimeRange(from, to)) {
    const opts: Intl.DateTimeFormatOptions = {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    };
    return `${start.toLocaleString('ar-EG', opts)} إلى ${end.toLocaleString('ar-EG', opts)}`;
  }
  const fromStr = start.toLocaleDateString('en-GB').replace(/\//g, '-');
  const toStr = end.toLocaleDateString('en-GB').replace(/\//g, '-');
  return fromStr === toStr ? fromStr : `${fromStr} إلى ${toStr}`;
}

export function formatQuantityValue(value: number): string {
  const num = Number(value || 0);
  if (Number.isInteger(num)) {
    return new Intl.NumberFormat('ar-EG', { maximumFractionDigits: 0 }).format(num);
  }
  return new Intl.NumberFormat('ar-EG', { maximumFractionDigits: 3 }).format(num);
}

export function fromDateInputValueStart(value: string) {
  if (!value) return '';
  const parts = value.split('-').map(Number);
  if (parts.length < 3) return '';
  const [year, month, day] = parts;
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

export function fromDateInputValueEnd(value: string) {
  if (!value) return '';
  const parts = value.split('-').map(Number);
  if (parts.length < 3) return '';
  const [year, month, day] = parts;
  const date = new Date(year, month - 1, day, 23, 59, 59, 999);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

export function formatPercent(value: number) {
  return `${Number(value || 0).toFixed(2)}%`;
}

export function relativePercent(value: number, values: number[]) {
  const maxValue = Math.max(...values.map((entry) => Math.abs(Number(entry || 0))), 1);
  return Math.max(8, Math.round((Math.abs(Number(value || 0)) / maxValue) * 100));
}

export const integerFormatter = (value: number) => new Intl.NumberFormat('ar-EG', { maximumFractionDigits: 0 }).format(value || 0);

/* INV-INVENTORY-REPORT-OUT-CODE: the inventory report's status column
rendered the backend's raw status code ('out' / 'low' / 'ok') as-is, so an
out-of-stock item showed the literal word "out". One shared label map for
every surface that shows a row status (on-screen table, Excel export):
known codes get their understandable label, unknown codes pass through
unchanged so a new backend code never renders blank. */
export function inventoryStatusLabel(status: string | null | undefined, isEn = false): string {
  if (!status) return isEn ? 'Healthy' : 'سليم';
  if (status === 'out') return isEn ? 'Out of stock' : 'نافد';
  if (status === 'low') return isEn ? 'Low stock' : 'منخفض';
  if (status === 'ok') return isEn ? 'Healthy' : 'سليم';
  return status;
}
