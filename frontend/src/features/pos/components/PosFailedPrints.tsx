import { useState, useSyncExternalStore } from 'react';
import { dismissReprint, listReprintQueue, retryReprint, subscribeReprintQueue } from '@/lib/pos-printing/reprint-queue';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { PrinterIcon } from '@/shared/components/icons/AppIcons';
import { Button } from '@/shared/ui/button';

/** Documents whose silent print did not succeed. Renders nothing while there are none. */
export function PosFailedPrints() {
  const jobs = useSyncExternalStore(subscribeReprintQueue, listReprintQueue);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);

  if (jobs.length === 0) return null;

  const retry = async (id: number) => {
    setBusyId(id);
    await retryReprint(id);
    setBusyId(null);
  };

  return (
    <div dir="rtl" style={{ display: 'flex', justifyContent: 'flex-start' }}>
      <Button type="button" variant="secondary" onClick={() => setOpen(true)} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 'var(--font-body)', borderColor: 'var(--warning)' }}>
        <PrinterIcon size={16} color="var(--warning)" />
        طباعة متعثرة ({jobs.length})
      </Button>
      <StandardDialog open={open} onClose={() => setOpen(false)} title="الطباعة المتعثرة" size="sm">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {jobs.map((job) => (
            <div key={job.id} data-testid="failed-print" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', border: '1px solid var(--border)', borderRadius: 8, padding: 8 }}>
              <div style={{ flex: '1 1 160px' }}>
                <div style={{ fontSize: 'var(--font-body)', fontWeight: 700, color: 'var(--text)' }}>{job.label}</div>
                <div style={{ fontSize: 'var(--font-micro)', color: job.unknown ? 'var(--warning)' : 'var(--muted)' }}>
                  {job.unknown ? 'ربما خرجت الورقة، راجع الطابعة قبل إعادة الطباعة' : 'لم تتم الطباعة'}
                  {' · '}
                  {new Date(job.queuedAt).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}
                </div>
              </div>
              <Button type="button" variant="primary" disabled={busyId !== null} onClick={() => void retry(job.id)}>إعادة الطباعة</Button>
              <Button type="button" variant="secondary" disabled={busyId === job.id} onClick={() => dismissReprint(job.id)}>تجاهل</Button>
            </div>
          ))}
        </div>
      </StandardDialog>
    </div>
  );
}
