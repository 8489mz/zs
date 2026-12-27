import assert from 'node:assert/strict';
import {
  buildCustomerSearchPredicate,
  calculatePagination,
  mapCustomerRow,
  mapSupplierRow,
  parsePartnersListQuery,
} from '../../src/modules/partners/helpers/partners-listing.helper';

const parsed = parsePartnersListQuery({ page: '0', pageSize: '500', q: '  ali  ', filter: 'vip' });
assert.equal(parsed.page, 1);
assert.equal(parsed.pageSize, 100);
assert.equal(parsed.q, 'ali');
assert.equal(parsed.filter, 'vip');
assert.equal(parsed.isUnpagedDefault, false);

const unpaged = parsePartnersListQuery({});
assert.equal(unpaged.isUnpagedDefault, true);

// INV-POS-CUSTOMER-SEARCH-PARAM: POS sends ?search=<term>&limit=10 —
// the parser must honor those aliases, or the search is silently
// ignored and POS shows the first customers by id (a wholesale
// customer added later never appears in POS search).
const posSearch = parsePartnersListQuery({ search: 'ابو يو', limit: '10' });
assert.equal(posSearch.q, 'ابو يو');
assert.equal(posSearch.pageSize, 10);
assert.equal(posSearch.isUnpagedDefault, false);

assert.deepEqual(
  mapCustomerRow({
    id: 7 as never,
    name: 'Ali',
    phone: null as never,
    address: null as never,
    balance: '4.5' as never,
    customer_type: 'vip' as never,
    credit_limit: '10' as never,
    store_credit_balance: '2' as never,
    company_name: null as never,
    tax_number: null as never,
  } as never),
  {
    id: '7',
    name: 'Ali',
    phone: '',
    address: '',
    customerCode: 'C-0007',
    balance: 4.5,
    repBalances: [],
    unassignedBalance: 0,
    type: 'vip',
    priceListId: null,
    creditLimit: 10,
    creditUnlimited: false,
    storeCreditBalance: 2,
    companyName: '',
    taxNumber: '',
    loyaltyPoints: 0,
    metadata: {},
  },
);

// INV-VAN-PRICE-LIST-WIRING: an assigned list survives the mapping.
assert.deepEqual(
  mapCustomerRow({
    id: 8 as never,
    name: 'Sara',
    phone: null as never,
    address: null as never,
    balance: '0' as never,
    customer_type: 'cash' as never,
    credit_limit: '0' as never,
    store_credit_balance: '0' as never,
    company_name: null as never,
    tax_number: null as never,
    price_list_id: 3 as never,
  } as never),
  {
    id: '8',
    name: 'Sara',
    phone: '',
    address: '',
    customerCode: 'C-0008',
    balance: 0,
    repBalances: [],
    unassignedBalance: 0,
    type: 'cash',
    priceListId: 3,
    creditLimit: 0,
    creditUnlimited: false,
    storeCreditBalance: 0,
    companyName: '',
    taxNumber: '',
    loyaltyPoints: 0,
    metadata: {},
  },
);

// INV-CUSTOMER-CODE-HONORED-ON-CREATE: a typed code is shown verbatim on
// the customers page — the old mapping mangled it into C-<trailing
// digits> ("CUST-TEST-99" -> "C-0099"), so the shop code never survived
// to the list. Only a missing code falls back to the generated C-<id>.
assert.equal(
  (
    mapCustomerRow({
      id: 99 as never,
      name: 'Shop',
      phone: null as never,
      address: null as never,
      balance: '0' as never,
      customer_type: 'cash' as never,
      credit_limit: '0' as never,
      store_credit_balance: '0' as never,
      company_name: null as never,
      tax_number: null as never,
      metadata: { customer_code: 'CUST-TEST-99' },
    } as never) as { customerCode: string }
  ).customerCode,
  'CUST-TEST-99',
);
assert.equal(
  (
    mapCustomerRow({
      id: 100 as never,
      name: 'Shop2',
      phone: null as never,
      address: null as never,
      balance: '0' as never,
      customer_type: 'cash' as never,
      credit_limit: '0' as never,
      store_credit_balance: '0' as never,
      company_name: null as never,
      tax_number: null as never,
      metadata: { customer_code: '#CUST-7' },
    } as never) as { customerCode: string }
  ).customerCode,
  'CUST-7',
);

assert.deepEqual(
  mapSupplierRow({
    id: 9 as never,
    name: 'Supp',
    phone: null as never,
    address: null as never,
    balance: '3.2' as never,
    notes: null as never,
  } as never),
  {
    id: '9',
    name: 'Supp',
    phone: '',
    address: '',
    balance: 3.2,
    notes: '',
    metadata: {},
    supplierType: 'supplier',
    overdraftLimit: null,
  },
);

assert.deepEqual(calculatePagination(4, 20, 35), { page: 2, pageSize: 20, totalItems: 35, totalPages: 2 });
assert.ok(buildCustomerSearchPredicate('ali'));
assert.equal(buildCustomerSearchPredicate(''), null);

console.log('partners listing helper checks passed');
