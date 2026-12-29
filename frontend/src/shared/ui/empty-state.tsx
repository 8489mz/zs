import type { ReactNode } from 'react';
import { InfoIcon } from '@/shared/components/icons/AppIcons';

interface EmptyStateProps {
  title: string;
  hint?: string;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ title, hint, action, className = '' }: EmptyStateProps) {
  return (
    <div className={`status-surface status-surface-empty ${className}`.trim()}>
      <div className="status-surface-icon" aria-hidden="true">
        <InfoIcon size={16} />
      </div>
      <div className="status-surface-copy">
        <strong>{title}</strong>
        {hint ? <span>{hint}</span> : null}
        {action ? <div className="status-surface-actions">{action}</div> : null}
      </div>
    </div>
  );
}
