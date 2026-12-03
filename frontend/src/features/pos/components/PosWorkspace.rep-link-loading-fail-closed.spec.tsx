import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode, RefObject } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PosWorkspace } from './PosWorkspace';

/*
 * INV-POS-REP-LINK-LOADING-FAIL-CLOSED (F12, user decision
 * 2026-12-02): a van rep must NEVER edit any product price. The
 * pre-fix loading window: useLinkedRep returned null WHILE the
 * /api/delivery-reps/linked-me query was still in flight, and
 * PosWorkspace read null as "not a rep", so the add/edit product
 * buttons (and Ctrl+Alt+N) showed until the response arrived; the
 * cache then closed them. The fix: the hook returns undefined
 * while the lookup is pending — "not yet known" — and PosWorkspace
 * hides both affordances until the check resolves.
 *
 * This spec deliberately does NOT mock useLinkedRep (unlike
 * PosWorkspace.rep-product-edit-gate.spec.tsx): it mocks the API
 * layer (deliveryRepsApi.linkedMe) and drives the REAL hook, so
 * the loading case fails on the pre-fix code — pre-fix the hook
 * returns null for a never-resolving query, PosWorkspace treats
 * it as a non-rep, and both affordances come out defined. The
 * resolved cases pin the other two states: null (non-rep) shows
 * the affordances, a rep id hides them. The rejected-lookup case
 * pins the deliberate fail-open-on-error: the editor stays
 * visible for the cashier and the server gate in
 * catalog-product-write.service.ts still blocks a rep save.
 *
 * Render harness follows PosWorkspace.keyboard-safety.spec.tsx:
 * the real PosWorkspace with usePosWorkspace mocked, the child
 * sections mocked, and the MainContent/Header props captured so
 * the defined-ness of the two affordances is asserted directly.
 * A fresh QueryClient per test: the loading case leaves a
 * never-settling query under the 'linked-rep-me' key, which
 * would poison a shared client for the later cases. CI proves
 * this spec; frontend Vitest is never run locally in this VM by
 * standing rule.
 */

const testState = vi.hoisted(() => ({
  pos: null as ReturnType<typeof createPosMock> | null,
  hasProductsPermission: true,
  mainContentProps: null as { onEditProduct?: unknown; onOpenNewProduct?: unknown } | null,
  headerProps: null as { onOpenNewProduct?: unknown } | null,
  linkedMe: vi.fn() as unknown as (...args: unknown[]) => Promise<{ linkedRepId: number | null }>,
}));

function renderWorkspace() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <PosWorkspace />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

vi.mock('@/shared/components/query-feedback', () => ({
  QueryFeedback: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/shared/ui/currency-symbol', () => ({
  CurrencySymbol: () => <span>ج.م</span>,
}));

vi.mock('@/features/pos/components/PosProductsPanel', () => ({
  PosProductsPanel: ({ searchInputRef }: { searchInputRef?: RefObject<HTMLInputElement | null> }) => (
    <input ref={searchInputRef} aria-label="barcode" />
  ),
}));

vi.mock('@/features/pos/components/pos-workspace/PosWorkspaceHeader', () => ({
  PosWorkspaceHeader: (props: { onOpenNewProduct?: unknown }) => {
    testState.headerProps = props;
    return <div data-testid="pos-header" data-add-defined={props.onOpenNewProduct ? 'yes' : 'no'} />;
  },
}));

vi.mock('@/features/pos/components/pos-workspace/PosWorkspaceMainContent', () => ({
  PosWorkspaceMainContent: (props: { onEditProduct?: unknown; onOpenNewProduct?: unknown }) => {
    testState.mainContentProps = props;
    return (
      <div
        data-testid="pos-main-content"
        data-edit-defined={props.onEditProduct ? 'yes' : 'no'}
        data-add-defined={props.onOpenNewProduct ? 'yes' : 'no'}
      />
    );
  },
}));

vi.mock('@/features/pos/components/pos-workspace/PosWorkspaceDock', () => ({
  PosWorkspaceDock: ({ onResetDraft }: { onResetDraft: () => void }) => (
    <button type="button" onClick={onResetDraft}>dock reset</button>
  ),
}));

vi.mock('@/features/pos/components/pos-workspace/PosWorkspaceStatusCards', () => ({
  PosWorkspaceStartupIssues: () => null,
}));

vi.mock('@/features/pos/hooks/usePosWorkspace', () => ({
  usePosWorkspace: () => testState.pos,
}));

vi.mock('@/shared/hooks/use-permission', () => ({
  useHasAnyPermission: () => testState.hasProductsPermission,
}));

vi.mock('@/shared/api/delivery-reps.api', () => ({
  deliveryRepsApi: { linkedMe: (...args: unknown[]) => testState.linkedMe(...args) },
}));

vi.mock('@/features/pos/components/PosCartPanel', async () => {
  function MockPosCartPanel(props: {
    cart: Array<{ lineKey: string }>;
    onRemoveSelectedItem: () => void;
    onDeleteDraft: (draftId: string) => void;
    onClearHeldDrafts: () => void;
  }) {
    return (
      <div>
        <span data-testid="cart-count">{props.cart.length}</span>
        <button type="button" onClick={props.onRemoveSelectedItem}>delete selected line</button>
        <button type="button" onClick={() => props.onDeleteDraft('held-1')}>delete held</button>
        <button type="button" onClick={props.onClearHeldDrafts}>clear held</button>
      </div>
    );
  }

  return { PosCartPanel: MockPosCartPanel };
});

function createPosMock() {
  const product = {
    id: 'p1',
    name: 'Tea',
    retailPrice: 10,
    wholesalePrice: 8,
    stock: 10,
    units: [],
  };
  const line = {
    lineKey: 'p1::piece::retail',
    productId: 'p1',
    name: 'Tea',
    qty: 1,
    price: 10,
    unitName: 'piece',
    priceType: 'retail',
  };

  return {
    search: '',
    setSearch: vi.fn(),
    customerId: '',
    setCustomerId: vi.fn(),
    discount: 0,
    setDiscount: vi.fn(),
    discountApprovalGranted: false,
    setDiscountApprovalGranted: vi.fn(),
    discountApprovalSecret: '',
    setDiscountApprovalSecret: vi.fn(),
    paidAmount: 10,
    cashAmount: 10,
    setCashAmount: vi.fn(),
    cardAmount: 0,
    setCardAmount: vi.fn(),
    paymentType: 'cash',
    setPaymentType: vi.fn(),
    paymentChannel: 'cash',
    setPaymentChannel: vi.fn(),
    note: '',
    setNote: vi.fn(),
    cart: [line],
    setCart: vi.fn(),
    selectedLineKey: line.lineKey,
    setSelectedLineKey: vi.fn(),
    priceType: 'retail',
    setPriceType: vi.fn(),
    branchId: '',
    setBranchId: vi.fn(),
    locationId: '',
    setLocationId: vi.fn(),
    productFilter: 'all',
    setProductFilter: vi.fn(),
    submitMessage: '',
    setSubmitMessage: vi.fn(),
    heldDrafts: [],
    heldDraftSummaries: [{ id: 'held-1', label: 'Held #1', total: 10, itemsCount: 1 }],
    recentProductIds: [],
    recentProducts: [],
    quickCustomerName: '',
    setQuickCustomerName: vi.fn(),
    quickCustomerPhone: '',
    setQuickCustomerPhone: vi.fn(),
    lastSale: null,
    quickAddCode: '',
    setQuickAddCode: vi.fn(),
    scannerMessage: '',
    setScannerMessage: vi.fn(),
    lastAddedLineKey: '',
    barcodeFocusTick: 0,
    customersQuery: { isLoading: false, error: null, data: [], refetch: vi.fn() },
    settingsQuery: { isLoading: false, error: null, data: { paperSize: 'receipt' }, refetch: vi.fn() },
    branchesQuery: { isLoading: false, error: null, data: [], refetch: vi.fn() },
    locationsQuery: { isLoading: false, error: null, data: [], refetch: vi.fn() },
    productsQuery: { isLoading: false, error: null, data: [product], refetch: vi.fn() },
    saleProducts: [product],
    filteredSaleProducts: [product],
    createSale: { isError: false, isPending: false },
    quickCustomerMutation: { isPending: false },
    discountAuthorizationMutation: { isPending: false, mutateAsync: vi.fn() },
    refetchCatalogs: vi.fn(),
    totals: { subTotal: 10, taxAmount: 0, total: 10 },
    changeAmount: 0,
    amountDue: 0,
    ownOpenShift: { id: 'shift-1' },
    canApplyDiscount: true,
    hasDiscountPermissionViolation: false,
    hasPricePermissionViolation: false,
    canSubmitSale: true,
    canSubmitHint: '',
    canShowLastSaleActions: false,
    handleQuickAddCodeSubmit: vi.fn(),
    handleAddProduct: vi.fn(),
    selectAdjacentCartLine: vi.fn(),
    removeSelectedItem: vi.fn(),
    removeItem: vi.fn(),
    changeSelectedQty: vi.fn(),
    setQty: vi.fn(),
    editSelectedQty: vi.fn(),
    holdDraft: vi.fn(),
    recallDraft: vi.fn(),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    clearHeldDrafts: vi.fn().mockResolvedValue(undefined),
    resetPosDraft: vi.fn(),
    fillPaidAmount: vi.fn(),
    setPaymentPreset: vi.fn(),
    handleQuickCustomerSubmit: vi.fn(),
    handleSubmit: vi.fn(),
    printReceiptNow: vi.fn(),
    printA4Now: vi.fn(),
    reprintLastSale: vi.fn(),
    completePostSaleCycle: vi.fn(),
    exportPdfNow: vi.fn(),
    exportHeldDrafts: vi.fn(),
  };
}

describe('POS workspace rep-link loading fail-closed (F12)', () => {
  beforeEach(() => {
    testState.pos = createPosMock();
    testState.hasProductsPermission = true;
    testState.mainContentProps = null;
    testState.headerProps = null;
    testState.linkedMe = vi.fn() as unknown as typeof testState.linkedMe;
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('hides the product editor and the add-product affordance while the link check is loading', () => {
    // The lookup never settles: the query stays pending, exactly the
    // window the pre-fix code left open. No waitFor — the affordances
    // must be hidden from the very first render, not after a delay.
    testState.linkedMe.mockImplementation(() => new Promise(() => {}));
    renderWorkspace();

    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-edit-defined', 'no');
    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-add-defined', 'no');
    expect(screen.getByTestId('pos-header')).toHaveAttribute('data-add-defined', 'no');
    expect(testState.mainContentProps?.onEditProduct).toBeUndefined();
    expect(testState.mainContentProps?.onOpenNewProduct).toBeUndefined();
    expect(testState.headerProps?.onOpenNewProduct).toBeUndefined();
  });

  it('shows the product editor and the add-product affordance once the link check resolves to a non-rep', async () => {
    testState.linkedMe.mockResolvedValue({ linkedRepId: null });
    renderWorkspace();

    await waitFor(() =>
      expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-edit-defined', 'yes'),
    );
    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-add-defined', 'yes');
    expect(screen.getByTestId('pos-header')).toHaveAttribute('data-add-defined', 'yes');
    expect(typeof testState.mainContentProps?.onEditProduct).toBe('function');
    expect(typeof testState.mainContentProps?.onOpenNewProduct).toBe('function');
    expect(typeof testState.headerProps?.onOpenNewProduct).toBe('function');
  });

  it('hides the product editor and the add-product affordance once the link check resolves to a linked rep', async () => {
    testState.linkedMe.mockResolvedValue({ linkedRepId: 7 });
    renderWorkspace();

    await waitFor(() =>
      expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-edit-defined', 'no'),
    );
    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-add-defined', 'no');
    expect(screen.getByTestId('pos-header')).toHaveAttribute('data-add-defined', 'no');
    expect(testState.mainContentProps?.onEditProduct).toBeUndefined();
    expect(testState.mainContentProps?.onOpenNewProduct).toBeUndefined();
    expect(testState.headerProps?.onOpenNewProduct).toBeUndefined();
  });

  it('keeps the editor visible when the link lookup fails — the server still blocks a rep save', async () => {
    testState.linkedMe.mockRejectedValue(new Error('network down'));
    renderWorkspace();

    await waitFor(() =>
      expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-edit-defined', 'yes'),
    );
    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-add-defined', 'yes');
    expect(screen.getByTestId('pos-header')).toHaveAttribute('data-add-defined', 'yes');
  });
});
