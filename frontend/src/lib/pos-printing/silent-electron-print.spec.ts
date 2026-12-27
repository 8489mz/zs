import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/shared/components/system-alert';
import { clearReprintQueue, listReprintQueue, REPRINT_QUEUE_CAP, retryReprint } from './reprint-queue';
import { printViaElectronSilent } from './silent-electron-print';

vi.mock('@/shared/components/system-alert', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));

const request = { html: '<p>x</p>', deviceName: 'POS-80', pageSize: 'receipt' };
const printHtmlSilent = vi.fn();

describe('silent Electron print', () => {
  beforeEach(() => {
    clearReprintQueue();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.warning).mockClear();
    printHtmlSilent.mockReset();
    (window as any).electronPrinter = { printHtmlSilent };
  });

  it('a printed document queues nothing', async () => {
    printHtmlSilent.mockResolvedValue({ ok: true });
    await expect(printViaElectronSilent(request, 'doc')).resolves.toBe('printed');
    expect(listReprintQueue()).toHaveLength(0);
  });

  it('a failed print is queued and retried only when the cashier asks', async () => {
    printHtmlSilent.mockResolvedValueOnce({ ok: false, error: 'no printer' });
    await expect(printViaElectronSilent(request, 'doc')).resolves.toBe('failed');
    expect(printHtmlSilent).toHaveBeenCalledTimes(1);
    const [job] = listReprintQueue();
    expect(job).toMatchObject({ label: 'doc', unknown: false });

    printHtmlSilent.mockResolvedValueOnce({ ok: true });
    await expect(retryReprint(job.id)).resolves.toBe('printed');
    expect(printHtmlSilent).toHaveBeenLastCalledWith(request);
    expect(listReprintQueue()).toHaveLength(0);
  });

  it('an unknown outcome asks the cashier to check the paper', async () => {
    printHtmlSilent.mockResolvedValue({ ok: false, unknown: true });
    await expect(printViaElectronSilent(request, 'doc')).resolves.toBe('unknown');
    expect(listReprintQueue()[0].unknown).toBe(true);
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain('راجع الورق');
  });

  it('a second click while a retry runs does not print twice', async () => {
    printHtmlSilent.mockResolvedValueOnce({ ok: false });
    await printViaElectronSilent(request, 'doc');
    const [job] = listReprintQueue();
    let finish: (value: unknown) => void = () => {};
    printHtmlSilent.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const first = retryReprint(job.id);
    await expect(retryReprint(job.id)).resolves.toBe('busy');
    finish({ ok: true });
    await first;
    expect(printHtmlSilent).toHaveBeenCalledTimes(2);
  });

  it('dropping the oldest document at the cap is announced', async () => {
    printHtmlSilent.mockResolvedValue({ ok: false });
    for (let i = 0; i <= REPRINT_QUEUE_CAP; i += 1) await printViaElectronSilent(request, `doc-${i}`);
    expect(listReprintQueue()).toHaveLength(REPRINT_QUEUE_CAP);
    await vi.waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.warning).mock.calls[0][0]).toContain('doc-0');
  });
});
