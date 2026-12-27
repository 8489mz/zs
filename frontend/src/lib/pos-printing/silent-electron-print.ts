/**
 * The one path for silent Electron printing: every caller gets the same
 * failure handling (reprint queue and a toast, never a modal dialog).
 * Nothing is sent again automatically.
 */
import { toast } from '@/shared/components/system-alert';
import { enqueueReprint, type PrintOutcome } from './reprint-queue';

const FAILED_MESSAGE = 'فشلت الطباعة وتمت إضافة المستند لقائمة إعادة الطباعة';
const UNKNOWN_MESSAGE = 'لم يتأكد خروج المستند من الطابعة. راجع الورق قبل إعادة طباعته من قائمة الطباعة المتعثرة';

async function send(request: Record<string, unknown>): Promise<PrintOutcome> {
  try {
    const res = await (window as any).electronPrinter.printHtmlSilent(request);
    if (res?.unknown) return 'unknown';
    return res && res.ok === false ? 'failed' : 'printed';
  } catch (error) {
    console.error('Silent print failed:', error);
    return 'failed';
  }
}

export async function printViaElectronSilent(request: Record<string, unknown>, label: string): Promise<PrintOutcome> {
  const outcome = await send(request);
  if (outcome === 'printed') return outcome;
  console.warn(`Silent print ${outcome}, queued for reprint: ${label}`);
  const dropped = enqueueReprint(label, () => send(request), outcome === 'unknown');
  if (dropped) toast.warning(`قائمة الطباعة المتعثرة ممتلئة، وحُذف منها أقدم مستند: ${dropped.label}`);
  toast.error(outcome === 'unknown' ? UNKNOWN_MESSAGE : FAILED_MESSAGE);
  return outcome;
}
