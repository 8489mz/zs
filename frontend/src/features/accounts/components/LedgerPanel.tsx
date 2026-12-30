import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Field } from '@/shared/ui/field';
import { CustomSelect } from '@/shared/ui/custom-select';
import { DataTable } from '@/shared/ui/data-table';
import { Button } from '@/shared/ui/button';
import { formatCurrency, formatDate } from '@/lib/format';
import type { Customer, CustomerLedgerEntry, LedgerPagination, LedgerSummary, Supplier, SupplierLedgerEntry } from '@/types/domain';
import { documentDetailsApi } from '@/shared/api/document-details';
import { AccountsInvoiceDetailCard } from '@/features/accounts/components/AccountsInvoiceDetailCard';
import { formatLedgerEntryType } from '@/features/accounts/utils/ledger-format.utils';

type Entry = CustomerLedgerEntry | SupplierLedgerEntry;
type SupportedDocumentType = 'sale' | 'purchase' | 'supplier_payment' | 'customer_payment' | 'purchase_return' | 'sale_return';
type SelectedLedgerDocument = { key: string; type: SupportedDocumentType; referenceId: string; label: string };

function readEntryText(entry: Entry, keys: string[]) {
  const row = entry as Entry & Record<string, unknown>;
  for (const key of keys) {
    const value = row[key];
    const text = String(value ?? '').trim();
    if (text) return text;
  }
  return '';
}

export function inferDocumentType(entry: Entry): SupportedDocumentType | '' {
  const referenceType = readEntryText(entry, ['reference_type', 'referenceType']).toLowerCase();
  const entryType = readEntryText(entry, ['entry_type', 'entryType', 'type']).toLowerCase();
  /* INV-STATEMENT-PAYMENT-DETAILS: a supplier payment is its own document
   * type, never a purchase. Without this early return the fallthrough
   * below classified it 'purchase' ('supplier_payment'.includes('supplier')),
   * and the payment id was then fed to purchaseById -- which 404s, or
   * silently shows an unrelated invoice when the ids collide. */
  if (referenceType === 'supplier_payment' || entryType === 'supplier_payment') return 'supplier_payment';
  /* INV-STATEMENT-CUSTOMER-PAYMENT-DETAILS: a customer payment /
   * van collection is its own document type, never a sale. Without
   * this early return the fallthrough below classified it 'sale'
   * ('customer_collection'.includes('customer')) and the reference
   * id -- the TRIP id on legacy van rows -- was fed to saleById,
   * which 404s SALE_NOT_FOUND (or shows an unrelated invoice when
   * the ids collide). */
  if (
    referenceType === 'customer_payment' ||
    referenceType === 'van_collection' ||
    referenceType === 'van_collection_reversal' ||
    entryType === 'customer_payment' ||
    entryType === 'customer_collection' ||
    entryType === 'customer_collection_reversal' ||
    entryType === 'collection'
  ) return 'customer_payment';
  /* INV-STATEMENT-RETURN-ROW-DETAILS: a return is its own document type,
   * never its parent invoice. Without this early return the fallthrough
   * below classified it 'purchase' ('purchase_return'.includes('purchase'))
   * or 'sale' ('sale_return'.includes('sale')), and the return id was then
   * fed to purchaseById / saleById -- which 404s with PURCHASE_NOT_FOUND,
   * or silently shows an unrelated invoice when the ids collide. The
   * reference_type on these rows is 'return_document'; the direction comes
   * from the entry_type (or, when it is missing, from the note). */
  if (referenceType === 'return_document' || entryType === 'purchase_return' || entryType === 'supplier_return' || entryType === 'sale_return' || entryType === 'customer_return' || entryType === 'sale_return_refund') {
    if (entryType === 'sale_return' || entryType === 'customer_return' || entryType === 'sale_return_refund') return 'sale_return';
    if (entryType === 'purchase_return' || entryType === 'supplier_return') return 'purchase_return';
    const returnNote = readEntryText(entry, ['note', 'description']).toLowerCase();
    if (returnNote.includes('sale return') || returnNote.includes('مرتجع مبيعات')) return 'sale_return';
    if (returnNote.includes('purchase return') || returnNote.includes('مرتجع مشتريات')) return 'purchase_return';
    return '';
  }
  if (referenceType === 'sale' || referenceType === 'purchase') return referenceType;

  const note = readEntryText(entry, ['note', 'description']);
  const docNo = readEntryText(entry, ['doc_no', 'docNo', 'documentNo']);

  if (entryType.includes('purchase') || entryType.includes('supplier') || /(^|\s)P-\d+/i.test(`${docNo} ${note}`) || note.includes('شراء')) {
    return 'purchase';
  }
  if (entryType.includes('sale') || entryType.includes('customer') || /(^|\s)S-\d+/i.test(`${docNo} ${note}`) || note.includes('بيع')) {
    return 'sale';
  }

  return '';
}

function inferDocumentId(entry: Entry, type: SupportedDocumentType | '') {
  const referenceType = readEntryText(entry, ['reference_type', 'referenceType']).toLowerCase();
  /* INV-STATEMENT-CUSTOMER-PAYMENT-DETAILS: legacy van collection
   * rows carry reference_id = trip id; the payment itself is named
   * only by its COL document number in the note. Resolve by that
   * number, never by the trip id. New rows carry the payment id. */
  if (type === 'customer_payment' && (referenceType === 'van_collection' || referenceType === 'van_collection_reversal')) {
    const note = readEntryText(entry, ['note', 'description']);
    const docMatch = note.match(/#((?:COL|REC)-[A-Z0-9-]+)/i);
    if (docMatch?.[1]) return docMatch[1].toUpperCase();
    if (referenceType === 'van_collection') return '';
  }
  const referenceId = readEntryText(entry, ['reference_id', 'referenceId']);
  if (referenceId) return referenceId;

  const docNo = readEntryText(entry, ['doc_no', 'docNo', 'documentNo']);
  const note = readEntryText(entry, ['note', 'description']);
  const haystack = `${docNo} ${note}`;

  if (type === 'sale') {
    const match = haystack.match(/\bS-(\d+)\b/i);
    if (match?.[1]) return match[1];
  }

  if (type === 'purchase') {
    const match = haystack.match(/\bP-(\d+)\b/i);
    if (match?.[1]) return match[1];
  }

  /* INV-STATEMENT-RETURN-ROW-DETAILS: a return id is never derivable
   * from its doc number (ZPR-261105-0592 carries a date and a sequence,
   * not the return id). Without reference_id there is no safe id to load
   * -- the generic digit fallback below would grab the date part
   * ('261105') and feed a wrong id to the return read. */
  if (type === 'purchase_return' || type === 'sale_return') return '';

  const genericMatch = haystack.match(/#?(\d+)/);
  return genericMatch?.[1] || '';
}

export function getDocumentReference(entry: Entry): SelectedLedgerDocument | null {
  const type = inferDocumentType(entry);
  if (type !== 'sale' && type !== 'purchase' && type !== 'supplier_payment' && type !== 'customer_payment' && type !== 'purchase_return' && type !== 'sale_return') return null;

  const referenceId = inferDocumentId(entry, type);
  if (!referenceId) return null;

  const docNo = readEntryText(entry, ['doc_no', 'docNo', 'documentNo']);
  const note = readEntryText(entry, ['note', 'description']);
  const label = docNo || note || (type === 'sale' ? `فاتورة بيع #${referenceId}` : type === 'supplier_payment' ? `سند صرف #${referenceId}` : type === 'customer_payment' ? `سند قبض #${referenceId}` : type === 'purchase_return' ? `مرتجع مشتريات #${referenceId}` : type === 'sale_return' ? `مرتجع مبيعات #${referenceId}` : `فاتورة شراء #${referenceId}`);

  return {
    key: `${type}-${referenceId}`,
    type,
    referenceId,
    label,
  };
}

export function LedgerPanel({
  title,
  value,
  onChange,
  options,
  emptyLabel,
  entries,
  search,
  onSearchChange,
  pagination,
  onPageChange,
  onPageSizeChange,
  summary,
  ledgerKind
}: {
  title: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<Customer | Supplier>;
  emptyLabel: string;
  entries: Entry[];
  search: string;
  onSearchChange: (value: string) => void;
  pagination?: LedgerPagination | null;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  summary?: LedgerSummary | null;
  ledgerKind?: 'customer' | 'supplier';
}) {
  const { t } = useTranslation();
  const selectedOption = useMemo(() => options.find((option) => String(option.id) === String(value)) || null, [options, value]);
  const [selectedDocument, setSelectedDocument] = useState<SelectedLedgerDocument | null>(null);

  useEffect(() => {
    setSelectedDocument(null);
  }, [value, search]);

  const saleDetailQuery = useQuery({
    queryKey: ['accounts-ledger-sale-detail', selectedDocument?.type, selectedDocument?.referenceId],
    queryFn: () => documentDetailsApi.saleById(String(selectedDocument?.referenceId || '')),
    enabled: selectedDocument?.type === 'sale' && Boolean(selectedDocument?.referenceId),
  });

  const purchaseDetailQuery = useQuery({
    queryKey: ['accounts-ledger-purchase-detail', selectedDocument?.type, selectedDocument?.referenceId],
    queryFn: () => documentDetailsApi.purchaseById(String(selectedDocument?.referenceId || '')),
    enabled: selectedDocument?.type === 'purchase' && Boolean(selectedDocument?.referenceId),
  });

  const supplierPaymentDetailQuery = useQuery({
    queryKey: ['accounts-ledger-supplier-payment-detail', selectedDocument?.type, selectedDocument?.referenceId],
    queryFn: () => documentDetailsApi.supplierPaymentById(String(selectedDocument?.referenceId || '')),
    enabled: selectedDocument?.type === 'supplier_payment' && Boolean(selectedDocument?.referenceId),
  });

  const customerPaymentDetailQuery = useQuery({
    queryKey: ['accounts-ledger-customer-payment-detail', selectedDocument?.type, selectedDocument?.referenceId],
    queryFn: () => documentDetailsApi.customerPaymentById(String(selectedDocument?.referenceId || '')),
    enabled: selectedDocument?.type === 'customer_payment' && Boolean(selectedDocument?.referenceId),
  });

  const returnDetailQuery = useQuery({
    queryKey: ['accounts-ledger-return-detail', selectedDocument?.type, selectedDocument?.referenceId],
    queryFn: () => documentDetailsApi.returnById(String(selectedDocument?.referenceId || '')),
    enabled: (selectedDocument?.type === 'purchase_return' || selectedDocument?.type === 'sale_return') && Boolean(selectedDocument?.referenceId),
  });

  function toggleDocument(entry: Entry) {
    const document = getDocumentReference(entry);
    if (!document) return;
    setSelectedDocument((current) => current?.key === document.key ? null : document);
  }

  const partySelectOptions = useMemo(() => ([
    { value: '', label: emptyLabel },
    ...options.map((option) => {
      const bal = Number((option as { balance?: number | string }).balance || 0);
      const hint = bal !== 0 ? ` (${formatCurrency(bal)})` : '';
      return {
        value: String(option.id),
        label: `${option.name}${hint}`,
      };
    }),
  ]), [options, emptyLabel]);

  const topBalanceOptions = useMemo(
    () =>
      [...options]
        .filter((option) => Number((option as { balance?: number | string }).balance || 0) > 0)
        .sort((a, b) => Number((b as { balance?: number | string }).balance || 0) - Number((a as { balance?: number | string }).balance || 0))
        .slice(0, 5),
    [options],
  );

  return (
    <div className="accounts-ledger-inner-content">
      <div className="inline-create-grid">
        <Field label={emptyLabel}>
          <CustomSelect
            value={value}
            onChange={onChange}
            options={partySelectOptions}
            placeholder={emptyLabel}
          />
        </Field>
        <Field label={t('accounts.ledger_panel.s0', "بحث داخل الكشف")}>
          <input value={search} onChange={(event) => onSearchChange(event.target.value)} placeholder={t('accounts.ledger_panel.s1', "رقم مستند أو ملاحظة")} disabled={!value} />
        </Field>
      </div>
      {topBalanceOptions.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' }}>
          <span className="quick-debtors-label">
            {ledgerKind === 'supplier' ? 'الأكثر استحقاقاً:' : 'الأعلى رصيداً:'}
          </span>
          {topBalanceOptions.map((option) => {
            const isSelected = String(option.id) === String(value);
            const bal = Number((option as { balance?: number | string }).balance || 0);
            const chipClass = ledgerKind === 'customer'
              ? `quick-debtor-chip quick-debtor-chip--customer ${isSelected ? 'quick-debtor-chip--customer-active' : ''}`
              : `quick-debtor-chip ${isSelected ? 'quick-debtor-chip--active' : ''}`;
            return (
              <button
                key={option.id}
                type="button"
                className={chipClass}
                onClick={() => onChange(String(option.id))}
              >
                <strong>{option.name}</strong>
                <span>{formatCurrency(bal)}</span>
              </button>
            );
          })}
        </div>
      )}
      {selectedOption ? (
        <div className="stats-grid compact-grid">
          <div className="stat-card"><span>{t('accounts.ledger_panel.s2', "الاسم")}</span><strong>{selectedOption.name}</strong></div>
          <div className="stat-card"><span>{t('accounts.ledger_panel.s3', "عدد القيود")}</span><strong>{summary?.totalItems ?? entries.length}</strong></div>
          <div className="stat-card"><span>{t('accounts.ledger_panel.s4', "إجمالي المدين")}</span><strong>{formatCurrency(summary?.debitTotal || 0)}</strong></div>
          <div className="stat-card"><span>{t('accounts.ledger_panel.s5', "إجمالي الدائن")}</span><strong>{formatCurrency(summary?.creditTotal || 0)}</strong></div>
          <div className="stat-card"><span>{t('accounts.ledger_panel.s6', "آخر رصيد")}</span><strong>{formatCurrency(summary?.lastBalance || 0)}</strong></div>
        </div>
      ) : null}
      {selectedOption && ledgerKind === 'customer' ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '8px',
            marginTop: '8px',
            marginBottom: '8px',
            padding: '8px 12px',
            backgroundColor: '#f8fafc',
            border: '1px solid #e2e8f0',
            borderRadius: '8px',
            fontSize: '12px',
            color: '#475569',
          }}
        >
          <span>يعرض كشف الحساب الحركات الآجلة والتحصيلات فقط؛ للاطلاع على فواتير العميل النقدية والآجلة كاملة اضغط الزر المقابل.</span>
          <a
            href={`/sales?search=${encodeURIComponent(selectedOption.name)}`}
            style={{
              backgroundColor: '#170e5e',
              color: '#ffffff',
              borderRadius: '7px',
              padding: '5px 12px',
              fontSize: '12px',
              fontWeight: 700,
              textDecoration: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            عرض كل فواتير العميل (نقدي وآجل)
          </a>
        </div>
      ) : null}
      <DataTable
        ariaLabel={title}
        density="compact"
        rows={entries}
        empty={<div className="muted small">{value ? t('accounts.ledger_panel.s7', "لا توجد قيود مطابقة لهذا الكشف.") : t('accounts.ledger_panel.s8', "اختر عنصرًا لعرض الكشف.")}</div>}
        columns={[
          {
            key: 'type',
            header: t('accounts.ledger_panel.s9', "النوع"),
            cell: (entry) =>
              formatLedgerEntryType(
                readEntryText(entry, ['entry_type', 'entryType', 'type']),
                readEntryText(entry, ['note', 'description']),
                {
                  referenceType: readEntryText(entry, ['reference_type', 'referenceType']),
                  ledgerKind,
                },
              ),
          },
          { key: 'note', header: t('accounts.ledger_panel.s10', "الملاحظة"), cell: (entry) => readEntryText(entry, ['note', 'description']) || '—' },
          { key: 'date', header: t('accounts.ledger_panel.s11', "التاريخ"), cell: (entry) => formatDate(readEntryText(entry, ['created_at', 'createdAt', 'date'])) },
          { key: 'debit', header: t('accounts.ledger_panel.s12', "مدين"), className: 'numeric-cell', cell: (entry) => {
            const row = entry as Entry & Record<string, unknown>;
            /* INV-SUPPLIER-PAGE-BILL-STATEMENT: an advance marker row
             * carries amount 0 — its cash lives in advanceAmount — so
             * the statement shows the advance as the withdrawal, never 0. */
            const entryType = readEntryText(entry, ['entry_type', 'entryType', 'type']);
            const advanceAmount = row.advanceAmount ?? row.advance_amount;
            const debit = entryType === 'supplier_advance' && advanceAmount != null ? Number(advanceAmount) : Number(row.debit || 0);
            return formatCurrency(debit);
          } },
          { key: 'credit', header: t('accounts.ledger_panel.s13', "دائن"), className: 'numeric-cell', cell: (entry) => formatCurrency(Number((entry as Entry & Record<string, unknown>).credit || 0)) },
          { key: 'balance', header: t('accounts.ledger_panel.s14', "الرصيد"), className: 'numeric-cell', cell: (entry) => formatCurrency(Number((entry as Entry & Record<string, unknown>).balance_after || (entry as Entry & Record<string, unknown>).balanceAfter || 0)) },
          {
            key: 'document',
            header: t('accounts.ledger_panel.s15', "الفاتورة"),
            cell: (entry) => {
              const document = getDocumentReference(entry);
              if (!document) return <span className="muted small">—</span>;
              return (
                <Button
                  type="button"
                  variant={selectedDocument?.key === document.key ? 'primary' : 'secondary'}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleDocument(entry);
                  }}
                >
                  {selectedDocument?.key === document.key ? t('accounts.ledger_panel.s16', "إخفاء التفاصيل") : t('accounts.ledger_panel.s17', "عرض التفاصيل")}
                </Button>
              );
            },
          },
        ]}
        rowKey={(entry, index) => `${readEntryText(entry, ['id']) || readEntryText(entry, ['doc_no', 'docNo']) || 'doc'}-${readEntryText(entry, ['created_at', 'createdAt', 'date']) || 'date'}-${index}`}
        onRowClick={(entry) => toggleDocument(entry)}
        rowClassName={(entry) => {
          const document = getDocumentReference(entry);
          if (!document) return undefined;
          return selectedDocument?.key === document.key ? 'table-row-selected table-row-clickable' : 'table-row-clickable';
        }}
        rowTitle={(entry) => {
          const document = getDocumentReference(entry);
          if (!document) return undefined;
          if (document.type === 'purchase_return' || document.type === 'sale_return') {
            return t('accounts.ledger_panel.s21', "اضغط لعرض تفاصيل المرتجع");
          }
          return document.type === 'supplier_payment' || document.type === 'customer_payment'
            ? t('accounts.ledger_panel.s20', "اضغط لعرض تفاصيل الدفع")
            : t('accounts.ledger_panel.s18', "اضغط لعرض تفاصيل الفاتورة");
        }}
        pagination={value ? {
          page: pagination?.page || 1,
          pageSize: pagination?.pageSize || 10,
          totalItems: pagination?.totalItems || entries.length,
          onPageChange,
          onPageSizeChange,
          itemLabel: t('accounts.ledger_panel.s19', "قيد")
        } : undefined}
      />
      {(entries.length > 0 || Boolean(selectedDocument)) && (
        <div className="page-stack" style={{ marginTop: 12 }}>
          <AccountsInvoiceDetailCard
            selectedLabel={selectedDocument?.label || ''}
            documentType={selectedDocument?.type || null}
            isLoading={saleDetailQuery.isLoading || purchaseDetailQuery.isLoading || supplierPaymentDetailQuery.isLoading || customerPaymentDetailQuery.isLoading || returnDetailQuery.isLoading}
            error={saleDetailQuery.error || purchaseDetailQuery.error || supplierPaymentDetailQuery.error || customerPaymentDetailQuery.error || returnDetailQuery.error}
            sale={saleDetailQuery.data || null}
            purchase={purchaseDetailQuery.data || null}
            supplierPayment={supplierPaymentDetailQuery.data || null}
            customerPayment={customerPaymentDetailQuery.data || null}
            returnDocument={returnDetailQuery.data || null}
          />
        </div>
      )}
    </div>
  );
}
