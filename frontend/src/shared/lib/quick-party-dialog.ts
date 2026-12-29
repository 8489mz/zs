export type QuickPartyDialogRequest = {
  tab: 'suppliers' | 'customers';
  partyId?: string;
  supplierSubTab?: 'invoices' | 'schedule';
};

export const QUICK_PARTY_DIALOG_EVENT = 'zsystems:open-quick-party-dialog';

export function openQuickPartyDialog(detail: QuickPartyDialogRequest): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<QuickPartyDialogRequest>(QUICK_PARTY_DIALOG_EVENT, { detail }));
}
