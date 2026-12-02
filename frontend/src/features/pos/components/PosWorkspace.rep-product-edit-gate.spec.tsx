import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode, RefObject } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PosWorkspace } from './PosWorkspace';

/*
 * F12 (user decision 2026-12-02): a van rep must NEVER edit any price
 * of any product. The POS hides the product editor for a linked rep:
 * - onEditProduct is undefined, so the double-click editor affordance
 *   (and the edit button) never appears;
 * - onOpenNewProduct is undefined, so the add button (rendered only
 *   when the prop is defined, PosProductsScrollContainer:196) never
 *   appears and the Ctrl+Alt+N shortcut calls onOpenNewProduct?.()
 *   on nothing.
 * A cashier who is NOT a linked rep keeps both affordances exactly
 * as today — the cashier default (INV-CASHIER-DEFAULT-MAXIMAL) is
 * untouched. The server gate in catalog-product-write.service.ts is
 * the real enforcement; this spec pins only the affordance.
 *
 * Render harness follows PosWorkspace.keyboard-safety.spec.tsx:
 * the real PosWorkspace with usePosWorkspace mocked, the child
 * sections mocked, and the MainContent/Header props captured so the
 * defined-ness of the two affordances is asserted directly.
 * The useLinkedRep hook is mocked per case (null = not a rep,
 * 7 = linked rep); the real hook is a thin useQuery over
 * deliveryRepsApi.linkedMe() and is covered by the backend spec's
 * source pins. CI proves this spec; frontend Vitest is never run
 * locally in this VM by standing rule.
 */

const testQueryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: 0 },
  },
});

const testState = vi.hoisted(() => ({
  pos: null as ReturnType<typeof createPosMock> | null,
  hasProductsPermission: true,
  linkedRepId: null as number | null,
  mainContentProps: null as { onEditProduct?: unknown; onOpenNewProduct?: unknown } | null,
  headerProps: null as { onOpenNewProduct?: unknown } | null,
}));

function renderWorkspace() {
  return render(
    <QueryClientProvider client={testQueryClient}>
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

vi.mock('@/features/pos/hooks/useLinkedRep', () => ({
  useLinkedRep: () => testState.linkedRepId,
}));

vi.mock('@/features/pos/components/PosCartPanel', async () => {
  const React = await import('react');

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

describe('POS workspace rep product-edit gate (F12)', () => {
  beforeEach(() => {
    testState.pos = createPosMock();
    testState.hasProductsPermission = true;
    testState.linkedRepId = null;
    testState.mainContentProps = null;
    testState.headerProps = null;
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('hides the product editor and the add-product affordance for a linked rep', () => {
    testState.linkedRepId = 7;
    renderWorkspace();

    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-edit-defined', 'no');
    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-add-defined', 'no');
    expect(screen.getByTestId('pos-header')).toHaveAttribute('data-add-defined', 'no');
    expect(testState.mainContentProps?.onEditProduct).toBeUndefined();
    expect(testState.mainContentProps?.onOpenNewProduct).toBeUndefined();
    expect(testState.headerProps?.onOpenNewProduct).toBeUndefined();
  });

  it('keeps the product editor and the add-product affordance for a non-rep cashier', () => {
    testState.linkedRepId = null;
    renderWorkspace();

    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-edit-defined', 'yes');
    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-add-defined', 'yes');
    expect(screen.getByTestId('pos-header')).toHaveAttribute('data-add-defined', 'yes');
    expect(typeof testState.mainContentProps?.onEditProduct).toBe('function');
    expect(typeof testState.mainContentProps?.onOpenNewProduct).toBe('function');
    expect(typeof testState.headerProps?.onOpenNewProduct).toBe('function');
  });

  it('hides the editor when the products permission is missing, but keeps the add affordance for a non-rep', () => {
    testState.hasProductsPermission = false;
    testState.linkedRepId = null;
    renderWorkspace();

    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-edit-defined', 'no');
    expect(screen.getByTestId('pos-main-content')).toHaveAttribute('data-add-defined', 'yes');
    expect(testState.mainContentProps?.onEditProduct).toBeUndefined();
    expect(typeof testState.mainContentProps?.onOpenNewProduct).toBe('function');
  });
});
