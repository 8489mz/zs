import { Selectable, sql } from '../../../database/kysely';
import { CustomerTable, SupplierTable } from '../../../database/database.types';
import { normalizeArabicSearch } from '../../../common/utils/arabic-search.util';

type CustomerRow = Selectable<CustomerTable>;
type SupplierRow = Selectable<SupplierTable>;

export type PartnersListQuery = {
  page: number;
  pageSize: number;
  q: string;
  filter: string;
  isUnpagedDefault: boolean;
};

export function parsePartnersListQuery(query: Record<string, unknown>): PartnersListQuery {
  const page = Math.max(1, Number(query.page || 1));
  // INV-POS-CUSTOMER-SEARCH-PARAM: POS sends ?search=<term>&limit=10.
  // Honor those aliases — ignoring them silently dropped the POS
  // customer search and returned the first customers by id, so a
  // later-added (e.g. wholesale) customer never appeared in POS.
  const pageSize = Math.max(1, Math.min(100, Number(query.pageSize || query.limit || 10)));
  const q = String(query.q || query.search || '').trim();
  const filter = String(query.filter || 'all').trim();
  const isUnpagedDefault =
    query.pageSize === undefined && query.page === undefined && query.limit === undefined;
  return { page, pageSize, q, filter, isUnpagedDefault };
}

export function mapCustomerRow(
  row: CustomerRow,
  repBalances?: Array<{ repId: number; repName: string; balance: number; totalDebit: number; totalCredit: number }>,
  // INV-CUSTOMER-REP-BALANCES-UNASSIGNED: the legacy opening balance
  // no rep owns (explicit total minus rep balances). The register
  // card's "مباشر/إدارة:" chip reads this field — without it the
  // breakdown visibly fails to reconcile.
  unassignedBalance?: number,
): Record<string, unknown> {
  let meta: any = {};
  if (typeof row.metadata === 'string') {
    try {
      meta = JSON.parse(row.metadata);
    } catch {
      meta = {};
    }
  } else if (row.metadata && typeof row.metadata === 'object') {
    meta = row.metadata;
  }
  // INV-CUSTOMER-CODE-HONORED-ON-CREATE: a typed code is shown verbatim;
  // only a missing code falls back to the generated C-<id>. The old code
  // mangled any typed code into C-<trailing digits> ("CUST-TEST-99" ->
  // "C-0099"), so the shop code never survived to the customers page.
  const rawCode = String(meta.customer_code || meta.code || '')
    .trim()
    .replace(/^#/, '');
  const custCode = rawCode ? rawCode : `C-${String(row.id).padStart(4, '0')}`;

  return {
    id: String(row.id),
    name: row.name || '',
    phone: row.phone || '',
    address: row.address || '',
    customerCode: custCode,
    balance: Number(row.balance || 0),
    repBalances: repBalances || [],
    unassignedBalance: Number(unassignedBalance ?? 0),
    type: row.customer_type || 'cash',
    // INV-VAN-PRICE-LIST-WIRING: the assigned list id, so the edit
    // form can reset it (without it the form resets to null on every
    // reopen — and the next save would detach the list).
    priceListId: row.price_list_id != null ? Number(row.price_list_id) : null,
    creditLimit: Number(row.credit_limit || 0),
    creditUnlimited: Boolean(row.credit_unlimited),
    storeCreditBalance: Number(row.store_credit_balance || 0),
    companyName: row.company_name || '',
    taxNumber: row.tax_number || '',
    loyaltyPoints: Number(row.loyalty_points || 0),
    metadata: meta,
  };
}

export function mapSupplierRow(row: SupplierRow): Record<string, unknown> {
  return {
    id: String(row.id),
    name: row.name || '',
    phone: row.phone || '',
    address: row.address || '',
    balance: Number(row.balance || 0),
    notes: row.notes || '',
    metadata: row.metadata || {},
    /* INV-SUPPLIER-TYPE-LIMIT-LISTED: the supplier page card and the
     * edit form reset read the type + limit from this list payload.
     * Without these two fields the form resets to 'supplier'/null on
     * every reopen — and the next save writes those defaults back,
     * silently reverting a stored freelancer + limit. Null limit
     * stays null (uncapped), never 0. */
    supplierType: row.supplier_type || 'supplier',
    overdraftLimit: row.overdraft_limit == null ? null : Number(row.overdraft_limit),
  };
}

export function buildCustomerSearchPredicate(q: string) {
  if (!q) return null;
  const term = `%${normalizeArabicSearch(q)}%`;
  const codeDigitsMatch = q.trim().match(/^(?:c[-\s]?|#)?0*(\d+)$/i);
  const numericId = codeDigitsMatch ? Number(codeDigitsMatch[1]) : null;
  if (numericId && Number.isInteger(numericId) && numericId > 0) {
    return sql<boolean>`(
      id = ${numericId}
      OR LPAD(CAST(id AS TEXT), 4, '0') LIKE ${term}
      OR TRANSLATE(LOWER(COALESCE(name, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
      OR lower(phone) like ${term}
      OR lower(cast(coalesce(metadata, '{}') as text)) like ${term}
    )`;
  }
  return sql<boolean>`(
    TRANSLATE(LOWER(COALESCE(name, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
    OR lower(phone) like ${term}
    OR LPAD(CAST(id AS TEXT), 4, '0') LIKE ${term}
    OR lower(cast(coalesce(metadata, '{}') as text)) like ${term}
    OR TRANSLATE(LOWER(COALESCE(address, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
    OR lower(customer_type) like ${term}
    OR TRANSLATE(LOWER(COALESCE(company_name, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
    OR lower(tax_number) like ${term}
  )`;
}

export function buildSupplierSearchPredicate(q: string) {
  if (!q) return null;
  const term = `%${normalizeArabicSearch(q)}%`;
  return sql<boolean>`(
    TRANSLATE(LOWER(COALESCE(name, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
    OR lower(phone) like ${term}
    OR TRANSLATE(LOWER(COALESCE(address, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
    OR TRANSLATE(LOWER(COALESCE(notes, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
  )`;
}

export function calculatePagination(page: number, pageSize: number, totalItems: number) {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  return { page: Math.min(page, totalPages), pageSize, totalItems, totalPages };
}
