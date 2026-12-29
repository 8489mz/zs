import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/app/query-keys';
import { Button } from '@/shared/ui/button';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { accountsApi } from '@/features/accounts/api/accounts.api';
import { formatCurrency } from '@/lib/format';
import { SupplierBalanceScheduleCard } from '@/features/accounts/components/SupplierBalanceScheduleCard';
import { CustomerBalanceInvoicesCard } from '@/features/accounts/components/CustomerBalanceInvoicesCard';
import {
  QUICK_PARTY_DIALOG_EVENT,
  type QuickPartyDialogRequest,
} from '@/shared/lib/quick-party-dialog';
import type { Customer, Supplier } from '@/types/domain';
import { XIcon, ClockIcon, SearchIcon, UsersIcon, ClipboardIcon } from '@/shared/components/icons/AppIcons';

function PhoneIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

type QuickPartyTab = 'suppliers' | 'customers';

function resolvePartyTabStyle(active: boolean): CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    height: '36px',
    padding: '0 13px',
    borderRadius: '8px',
    border: active ? '1px solid #170e5e' : '1px solid #e2e8f0',
    background: active ? '#170e5e' : '#ffffff',
    color: active ? '#ffffff' : '#334155',
    fontSize: '12.5px',
    fontWeight: 600,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    transition: 'none',
    boxSizing: 'border-box',
  };
}

export function SupplierQuickPaymentDialog() {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<QuickPartyTab>('suppliers');
  const [supplierSubTab, setSupplierSubTab] = useState<'invoices' | 'schedule'>('invoices');

  // Supplier state
  const [selectedSupplierId, setSelectedSupplierId] = useState('');
  const [supplierSearchText, setSupplierSearchText] = useState('');
  const [isSupplierDropdownOpen, setIsSupplierDropdownOpen] = useState(false);
  const [supplierFocusedIndex, setSupplierFocusedIndex] = useState(-1);

  // Customer state
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [customerSearchText, setCustomerSearchText] = useState('');
  const [isCustomerDropdownOpen, setIsCustomerDropdownOpen] = useState(false);
  const [customerFocusedIndex, setCustomerFocusedIndex] = useState(-1);

  const suppliersQuery = useQuery({
    queryKey: [...queryKeys.suppliers, 'quick-payment-lookup'],
    queryFn: () => accountsApi.suppliers(),
    enabled: isOpen && activeTab === 'suppliers',
  });

  const customersQuery = useQuery({
    queryKey: [...queryKeys.customers, 'quick-payment-lookup'],
    queryFn: () => accountsApi.customers(),
    enabled: isOpen && activeTab === 'customers',
  });

  const suppliers = useMemo(() => suppliersQuery.data || [], [suppliersQuery.data]);
  const customers = useMemo(() => customersQuery.data || [], [customersQuery.data]);

  const selectedSupplier = useMemo(
    () => suppliers.find((supplier) => String(supplier.id) === selectedSupplierId) || null,
    [suppliers, selectedSupplierId],
  );
  const selectedCustomer = useMemo(
    () => customers.find((customer) => String(customer.id) === selectedCustomerId) || null,
    [customers, selectedCustomerId],
  );

  const filteredSuppliers = useMemo(() => {
    const query = supplierSearchText.trim().toLowerCase();
    if (!query) return suppliers;
    if (selectedSupplier && query === String(selectedSupplier.name || '').trim().toLowerCase()) {
      return suppliers;
    }
    const cleanDigits = query.replace(/\D/g, '');
    return suppliers.filter((s: Supplier) => {
      const matchName = String(s.name || '').toLowerCase().includes(query);
      const matchPhone = cleanDigits && String(s.phone || '').replace(/\D/g, '').includes(cleanDigits);
      return matchName || matchPhone;
    });
  }, [suppliers, supplierSearchText, selectedSupplier]);

  const filteredCustomers = useMemo(() => {
    const query = customerSearchText.trim().toLowerCase();
    if (!query) return customers;
    if (selectedCustomer && query === String(selectedCustomer.name || '').trim().toLowerCase()) {
      return customers;
    }
    const cleanDigits = query.replace(/\D/g, '');
    return customers.filter((c: Customer) => {
      const matchName = String(c.name || '').toLowerCase().includes(query);
      const matchPhone = cleanDigits && String(c.phone || '').replace(/\D/g, '').includes(cleanDigits);
      return matchName || matchPhone;
    });
  }, [customers, customerSearchText, selectedCustomer]);

  const topSuppliers = useMemo(() => {
    return [...suppliers]
      .filter((s: Supplier) => Number(s.balance || 0) > 0)
      .sort((a: Supplier, b: Supplier) => Number(b.balance || 0) - Number(a.balance || 0))
      .slice(0, 5);
  }, [suppliers]);

  const topCustomers = useMemo(() => {
    return [...customers]
      .filter((c: Customer) => Number(c.balance || 0) > 0)
      .sort((a: Customer, b: Customer) => Number(b.balance || 0) - Number(a.balance || 0))
      .slice(0, 5);
  }, [customers]);

  function handleSelectSupplier(s: Supplier) {
    setSelectedSupplierId(String(s.id));
    setSupplierSearchText(s.name || '');
    setIsSupplierDropdownOpen(false);
    setSupplierFocusedIndex(-1);
  }

  function handleClearSupplier() {
    setSelectedSupplierId('');
    setSupplierSearchText('');
    setIsSupplierDropdownOpen(false);
    setSupplierFocusedIndex(-1);
  }

  function handleSelectCustomer(c: Customer) {
    setSelectedCustomerId(String(c.id));
    setCustomerSearchText(c.name || '');
    setIsCustomerDropdownOpen(false);
    setCustomerFocusedIndex(-1);
  }

  function handleClearCustomer() {
    setSelectedCustomerId('');
    setCustomerSearchText('');
    setIsCustomerDropdownOpen(false);
    setCustomerFocusedIndex(-1);
  }

  function closeDialog() {
    setIsOpen(false);
    handleClearSupplier();
    handleClearCustomer();
  }

  useEffect(() => {
    if (selectedSupplier) {
      setSupplierSearchText(selectedSupplier.name || '');
    }
  }, [selectedSupplier]);

  useEffect(() => {
    if (selectedCustomer) {
      setCustomerSearchText(selectedCustomer.name || '');
    }
  }, [selectedCustomer]);

  // Listen to explicit programmatic open requests from Suppliers, Customers, and Accounts screens
  useEffect(() => {
    function handleOpenEvent(event: Event) {
      const detail = (event as CustomEvent<QuickPartyDialogRequest>).detail;
      if (!detail) return;
      setActiveTab(detail.tab);
      if (detail.tab === 'suppliers') {
        setSupplierSubTab(detail.supplierSubTab || 'schedule');
        if (detail.partyId) {
          setSelectedSupplierId(String(detail.partyId));
          setIsSupplierDropdownOpen(false);
        }
      } else if (detail.tab === 'customers') {
        if (detail.partyId) {
          setSelectedCustomerId(String(detail.partyId));
          setIsCustomerDropdownOpen(false);
        }
      }
      setIsOpen(true);
    }

    window.addEventListener(QUICK_PARTY_DIALOG_EVENT, handleOpenEvent);
    return () => window.removeEventListener(QUICK_PARTY_DIALOG_EVENT, handleOpenEvent);
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (isOpen && (event.key === 'Escape' || event.key === 'Esc')) {
        if (isSupplierDropdownOpen) {
          event.preventDefault();
          setIsSupplierDropdownOpen(false);
          return;
        }
        if (isCustomerDropdownOpen) {
          event.preventDefault();
          setIsCustomerDropdownOpen(false);
          return;
        }
        const hasInnerModal = document.querySelector('.supplier-payment-dialog-overlay .dialog-overlay');
        if (hasInnerModal) {
          return;
        }
        event.preventDefault();
        closeDialog();
        return;
      }

      const key = String(event.key || '').toLowerCase();
      const isSupplierShortcut = event.ctrlKey
        && event.altKey
        && (event.code === 'KeyD' || key === 'd' || event.key === 'ي' || event.key === 'د');

      const isCustomerShortcut = event.ctrlKey
        && event.altKey
        && (event.code === 'KeyC' || key === 'c' || event.key === 'ؤ');

      if (isSupplierShortcut) {
        event.preventDefault();
        if (!isOpen) {
          setActiveTab('suppliers');
          setSupplierSubTab('schedule');
          setIsOpen(true);
        } else if (activeTab !== 'suppliers') {
          setActiveTab('suppliers');
        } else {
          closeDialog();
        }
      } else if (isCustomerShortcut) {
        event.preventDefault();
        if (!isOpen) {
          setActiveTab('customers');
          setIsOpen(true);
        } else if (activeTab !== 'customers') {
          setActiveTab('customers');
        } else {
          closeDialog();
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, activeTab, isSupplierDropdownOpen, isCustomerDropdownOpen]);

  useEffect(() => {
    if (!isOpen) return;
    if (activeTab === 'suppliers' && !selectedSupplierId && suppliers.length === 1) {
      handleSelectSupplier(suppliers[0]);
    }
    if (activeTab === 'customers' && !selectedCustomerId && customers.length === 1) {
      handleSelectCustomer(customers[0]);
    }
  }, [isOpen, activeTab, selectedSupplierId, selectedCustomerId, suppliers, customers]);

  if (!isOpen) return null;

  const activePartyTitle = activeTab === 'suppliers'
    ? (selectedSupplier ? `مستحقات وحساب المورد: ${selectedSupplier.name}` : t('accounts.supplier_quick_payment_dialog.s1', "نافذة التحصيل والدفع السريع"))
    : (selectedCustomer ? `حساب وفواتير العميل: ${selectedCustomer.name}` : t('accounts.supplier_quick_payment_dialog.s1', "نافذة التحصيل والدفع السريع"));

  const activePartySubtitle = activeTab === 'suppliers'
    ? t('accounts.supplier_quick_payment_dialog.s2', "سداد وجدولة مستحقات الموردين ومتابعة فواتير المشتريات الفورية.")
    : t('accounts.supplier_quick_payment_dialog.s3', "استقبال وتحصيل مديونيات العملاء ومتابعة الفواتير مع إرسال الإيصال.");

  const currentSearchText = activeTab === 'suppliers' ? supplierSearchText : customerSearchText;
  const currentSelectedId = activeTab === 'suppliers' ? selectedSupplierId : selectedCustomerId;
  const currentDropdownOpen = activeTab === 'suppliers' ? isSupplierDropdownOpen : isCustomerDropdownOpen;
  const currentTopParties = activeTab === 'suppliers' ? topSuppliers : topCustomers;

  return (
    <StandardDialog
      open={isOpen}
      onClose={closeDialog}
      compact
      title={activePartyTitle}
      subtitle={activePartySubtitle}
      width="min(1140px, 96vw)"
      height="min(88vh, 760px)"
      ariaLabel={t('accounts.supplier_quick_payment_dialog.s0', "التحصيل والدفع السريع")}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', gap: '10px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '11.5px', color: '#64748b' }}>
            الاختصارات: <strong style={{ color: '#334155', fontFamily: 'monospace' }}>Ctrl+Alt+D</strong> للموردين · <strong style={{ color: '#334155', fontFamily: 'monospace' }}>Ctrl+Alt+C</strong> للعملاء
          </span>
          <Button type="button" variant="secondary" onClick={closeDialog}>
            {t('accounts.supplier_quick_payment_dialog.s28', "إغلاق النافذة")}
          </Button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', height: '100%', minHeight: 0, overflow: 'hidden' }}>
        {/* Pinned Compact Control Strip: Party Switcher + Searchable Input + Wrapping Top-Debtor Chips */}
        <div
          style={{
            flexShrink: 0,
            padding: '10px 12px',
            borderRadius: '10px',
            border: '1px solid #e2e8f0',
            background: '#f8fafc',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            {/* Party Switcher */}
            <div role="tablist" aria-label={t('accounts.supplier_quick_payment_dialog.s5', "نوع الطرف")} style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'suppliers'}
                style={resolvePartyTabStyle(activeTab === 'suppliers')}
                onClick={() => setActiveTab('suppliers')}
              >
                <ClipboardIcon size={14} />
                <span>{t('accounts.supplier_quick_payment_dialog.s6', "الموردون (سداد وجدولة)")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'customers'}
                style={resolvePartyTabStyle(activeTab === 'customers')}
                onClick={() => setActiveTab('customers')}
              >
                <UsersIcon size={14} />
                <span>{t('accounts.supplier_quick_payment_dialog.s7', "العملاء (استقبال وتحصيل)")}</span>
              </button>
            </div>

            {/* Searchable Party Input */}
            <div className="quick-searchable-combobox" style={{ flex: 1, minWidth: '240px' }}>
              <div className="quick-searchable-input-wrapper">
                <span className="quick-searchable-icon" style={{ display: 'inline-flex', alignItems: 'center' }}>
                  <SearchIcon size={15} />
                </span>
                <input
                  type="text"
                  className="quick-searchable-input"
                  style={{ height: '36px', fontSize: '13px' }}
                  value={currentSearchText}
                  onChange={(e) => {
                    if (activeTab === 'suppliers') {
                      setSupplierSearchText(e.target.value);
                      setIsSupplierDropdownOpen(true);
                      setSupplierFocusedIndex(-1);
                      if (selectedSupplierId && e.target.value !== selectedSupplier?.name) {
                        setSelectedSupplierId('');
                      }
                    } else {
                      setCustomerSearchText(e.target.value);
                      setIsCustomerDropdownOpen(true);
                      setCustomerFocusedIndex(-1);
                      if (selectedCustomerId && e.target.value !== selectedCustomer?.name) {
                        setSelectedCustomerId('');
                      }
                    }
                  }}
                  onFocus={(e) => {
                    e.target.select();
                    if (activeTab === 'suppliers') setIsSupplierDropdownOpen(true);
                    else setIsCustomerDropdownOpen(true);
                  }}
                  onKeyDown={(e) => {
                    const list = activeTab === 'suppliers' ? filteredSuppliers : filteredCustomers;
                    const focused = activeTab === 'suppliers' ? supplierFocusedIndex : customerFocusedIndex;
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      if (activeTab === 'suppliers') {
                        setIsSupplierDropdownOpen(true);
                        setSupplierFocusedIndex((prev) => (prev < list.length - 1 ? prev + 1 : 0));
                      } else {
                        setIsCustomerDropdownOpen(true);
                        setCustomerFocusedIndex((prev) => (prev < list.length - 1 ? prev + 1 : 0));
                      }
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      if (activeTab === 'suppliers') {
                        setIsSupplierDropdownOpen(true);
                        setSupplierFocusedIndex((prev) => (prev > 0 ? prev - 1 : list.length - 1));
                      } else {
                        setIsCustomerDropdownOpen(true);
                        setCustomerFocusedIndex((prev) => (prev > 0 ? prev - 1 : list.length - 1));
                      }
                    } else if (e.key === 'Enter') {
                      e.preventDefault();
                      if (currentDropdownOpen && focused >= 0 && list[focused]) {
                        if (activeTab === 'suppliers') handleSelectSupplier(list[focused] as Supplier);
                        else handleSelectCustomer(list[focused] as Customer);
                      } else if (list.length === 1) {
                        if (activeTab === 'suppliers') handleSelectSupplier(list[0] as Supplier);
                        else handleSelectCustomer(list[0] as Customer);
                      }
                    } else if (e.key === 'Escape') {
                      if (activeTab === 'suppliers') setIsSupplierDropdownOpen(false);
                      else setIsCustomerDropdownOpen(false);
                    }
                  }}
                  placeholder={
                    activeTab === 'suppliers'
                      ? t('accounts.supplier_quick_payment_dialog.s9', "ابحث عن المورد بالاسم أو رقم الهاتف...")
                      : t('accounts.supplier_quick_payment_dialog.s19', "ابحث عن العميل بالاسم أو رقم الهاتف...")
                  }
                />
                {currentSearchText || currentSelectedId ? (
                  <button
                    type="button"
                    className="quick-searchable-clear"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (activeTab === 'suppliers') handleClearSupplier();
                      else handleClearCustomer();
                    }}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (activeTab === 'suppliers') handleClearSupplier();
                      else handleClearCustomer();
                    }}
                    title="إلغاء الاختيار ومسح البحث"
                    aria-label={t('accounts.supplier_quick_payment_dialog.s11', "مسح البحث")}
                  >
                    <XIcon size={12} />
                  </button>
                ) : null}
              </div>

              {currentDropdownOpen ? (
                <div className="quick-searchable-dropdown">
                  {activeTab === 'suppliers' ? (
                    filteredSuppliers.length > 0 ? (
                      filteredSuppliers.map((supplier: Supplier, index: number) => (
                        <button
                          key={supplier.id}
                          type="button"
                          className={`quick-searchable-item ${index === supplierFocusedIndex ? 'quick-searchable-item--active' : ''} ${String(supplier.id) === selectedSupplierId ? 'quick-searchable-item--selected' : ''}`}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleSelectSupplier(supplier);
                          }}
                          onClick={() => handleSelectSupplier(supplier)}
                        >
                          <div className="quick-searchable-item-info">
                            <span className="quick-searchable-item-name">{supplier.name}</span>
                            {supplier.phone ? (
                              <span className="quick-searchable-item-phone" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                <PhoneIcon size={12} /> {supplier.phone}
                              </span>
                            ) : null}
                          </div>
                          <span className="quick-searchable-item-balance">
                            {formatCurrency(Number(supplier.balance || 0))}
                          </span>
                        </button>
                      ))
                    ) : (
                      <div className="quick-searchable-empty">
                        {t('accounts.supplier_quick_payment_dialog.s12', "لا يوجد مورد مطابق لـ \"")}{supplierSearchText}"
                      </div>
                    )
                  ) : filteredCustomers.length > 0 ? (
                    filteredCustomers.map((customer: Customer, index: number) => (
                      <button
                        key={customer.id}
                        type="button"
                        className={`quick-searchable-item ${index === customerFocusedIndex ? 'quick-searchable-item--active' : ''} ${String(customer.id) === selectedCustomerId ? 'quick-searchable-item--selected' : ''}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleSelectCustomer(customer);
                        }}
                        onClick={() => handleSelectCustomer(customer)}
                      >
                        <div className="quick-searchable-item-info">
                          <span className="quick-searchable-item-name">{customer.name}</span>
                          {customer.phone ? (
                            <span className="quick-searchable-item-phone" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <PhoneIcon size={12} /> {customer.phone}
                            </span>
                          ) : null}
                        </div>
                        <span className="quick-searchable-item-balance quick-searchable-item-balance--customer">
                          {formatCurrency(Number(customer.balance || 0))}
                        </span>
                      </button>
                    ))
                  ) : (
                    <div className="quick-searchable-empty">
                      {t('accounts.supplier_quick_payment_dialog.s22', "لا يوجد عميل مطابق لـ \"")}{customerSearchText}"
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </div>

          {/* Wrapping Quick-Select Top Debtors Chips (zero horizontal clipping!) */}
          {currentTopParties.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', paddingTop: '6px', borderTop: '1px dashed #cbd5e1' }}>
              <span className="quick-debtors-label" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                <ClockIcon size={13} style={{ color: '#d97706' }} />
                {activeTab === 'suppliers'
                  ? t('accounts.supplier_quick_payment_dialog.s15', "اختيار سريع للموردين الأكثر مديونية:")
                  : t('accounts.supplier_quick_payment_dialog.s25', "اختيار سريع للعملاء الأكثر مديونية:")}
              </span>
              {currentTopParties.map((party) => {
                const isSelected = currentSelectedId === String(party.id);
                const chipClass = activeTab === 'suppliers'
                  ? `quick-debtor-chip ${isSelected ? 'quick-debtor-chip--active' : ''}`
                  : `quick-debtor-chip quick-debtor-chip--customer ${isSelected ? 'quick-debtor-chip--customer-active' : ''}`;
                return (
                  <button
                    key={party.id}
                    type="button"
                    className={chipClass}
                    onClick={() => {
                      if (activeTab === 'suppliers') handleSelectSupplier(party as Supplier);
                      else handleSelectCustomer(party as Customer);
                    }}
                  >
                    <strong>{party.name}</strong>
                    <span>{formatCurrency(Number(party.balance || 0))}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Scrollable Workspace Body (never scrolls the header, tabs, or close button out of view) */}
        <div
          className="thin-scrollbar"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overflowX: 'hidden',
            paddingInlineEnd: '2px',
          }}
        >
          {activeTab === 'suppliers' ? (
            selectedSupplier ? (
              <SupplierBalanceScheduleCard
                supplier={selectedSupplier}
                defaultSubTab={supplierSubTab}
                embedded
              />
            ) : (
              <div className="quick-empty-guide" style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box' }}>
                <div className="quick-empty-icon" style={{ width: '52px', height: '52px', borderRadius: '50%', background: 'rgba(23, 12, 92, 0.08)', color: 'var(--primary, #170c5c)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 10px' }}>
                  <ClipboardIcon size={24} />
                </div>
                <div className="quick-empty-title">{t('accounts.supplier_quick_payment_dialog.s16', "اختر مورداً لبدء المتابعة")}</div>
                <div className="quick-empty-hint">
                  {t('accounts.supplier_quick_payment_dialog.s17', "اكتب اسم المورد أو رقم هاتفه في مربع البحث بالأعلى، أو اضغط على أحد أزرار الاختيار السريع لعرض تفاصيل الجدولة وتسديد الأقساط.")}
                </div>
              </div>
            )
          ) : selectedCustomer ? (
            <CustomerBalanceInvoicesCard customer={selectedCustomer} embedded />
          ) : (
            <div className="quick-empty-guide" style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box' }}>
              <div className="quick-empty-icon" style={{ width: '52px', height: '52px', borderRadius: '50%', background: 'rgba(23, 12, 92, 0.08)', color: 'var(--primary, #170c5c)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 10px' }}>
                <UsersIcon size={24} />
              </div>
              <div className="quick-empty-title">{t('accounts.supplier_quick_payment_dialog.s26', "اختر عميلاً لعرض فواتيره وتسجيل التحصيل")}</div>
              <div className="quick-empty-hint">
                {t('accounts.supplier_quick_payment_dialog.s27', "اختر العميل من القائمة بالأعلى أو اضغط على أحد أزرار الاختيار السريع لعرض كشف حسابه وفواتيره السابقة وتسجيل التحصيل.")}
              </div>
            </div>
          )}
        </div>
      </div>
    </StandardDialog>
  );
}
