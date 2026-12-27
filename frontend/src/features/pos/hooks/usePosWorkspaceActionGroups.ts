import type { ListPricingResult } from "@/features/pos/hooks/usePosPriceListPricing";
import type { Dispatch, SetStateAction } from "react";
import type {
  PaymentType,
  PaymentChannel,
  HeldPosDraft,
} from "@/features/pos/hooks/usePosWorkspace";
import type { PosItem, PosPriceType } from "@/features/pos/types/pos.types";
import type { Customer, Product, Sale, AppSettings } from "@/types/domain";
import type { CreatePosSaleInput } from "@/features/pos/contracts";
import { createPosWorkspaceAsyncActions } from "@/features/pos/hooks/pos-workspace-actions/createPosWorkspaceAsyncActions";
import { createPosWorkspaceBaseActions } from "@/features/pos/hooks/pos-workspace-actions/createPosWorkspaceBaseActions";
import { createPosWorkspaceReceiptActions } from "@/features/pos/hooks/pos-workspace-actions/createPosWorkspaceReceiptActions";

export interface PosWorkspaceActionParams {
  cart: PosItem[];
  setCart: Dispatch<SetStateAction<PosItem[]>>;
  selectedLineKey: string;
  setSelectedLineKey: Dispatch<SetStateAction<string>>;
  customerId: string;
  setCustomerId: Dispatch<SetStateAction<string>>;
  authUserName?: string;
  discount: number;
  setDiscount: Dispatch<SetStateAction<number>>;
  tipAmount?: number;
  setTipAmount?: Dispatch<SetStateAction<number>>;
  loyaltyPointsRedeemed?: number;
  setLoyaltyPointsRedeemed?: Dispatch<SetStateAction<number>>;
  deliveryFee: number;
  setDeliveryFee: Dispatch<SetStateAction<number>>;
  discountApprovalGranted: boolean;
  setDiscountApprovalGranted: Dispatch<SetStateAction<boolean>>;
  discountApprovalSecret: string;
  setDiscountApprovalSecret: Dispatch<SetStateAction<string>>;
  wholesaleApprovalGranted: boolean;
  setWholesaleApprovalGranted: Dispatch<SetStateAction<boolean>>;
  wholesaleApprovalSecret: string;
  setWholesaleApprovalSecret: Dispatch<SetStateAction<string>>;
  cashAmount: number;
  setCashAmount: Dispatch<SetStateAction<number>>;
  tenderedAmount?: number;
  setTenderedAmount?: Dispatch<SetStateAction<number>>;
  excessDisposition?: "change" | "account";
  setExcessDisposition?: Dispatch<SetStateAction<"change" | "account">>;
  selectedCustomerBalance?: number;
  selectedCustomerStoreCreditBalance?: number;
  cardAmount: number;
  setCardAmount: Dispatch<SetStateAction<number>>;
  transferAmount: number;
  setTransferAmount: Dispatch<SetStateAction<number>>;
  paymentType: PaymentType;
  setPaymentType: Dispatch<SetStateAction<PaymentType>>;
  paymentChannel: PaymentChannel;
  setPaymentChannel: Dispatch<SetStateAction<PaymentChannel>>;
  note: string;
  setNote: Dispatch<SetStateAction<string>>;
  search: string;
  setSearch: Dispatch<SetStateAction<string>>;
  priceType: PosPriceType;
  setPriceType: Dispatch<SetStateAction<PosPriceType>>;
  // INV-VAN-PRICE-LIST-WIRING: true while a customer is selected — the
  // panel locks the tier toggle and shows the derived tier.
  isPriceTypeLocked: boolean;
  branchId: string;
  locationId: string;
  /** Product ids currently 86'd for this branch (INV-REST-FNB-TRUTH-2,
   * R-I11) — handleAddProduct refuses them with a named message. */
  eightySixedProductIds?: Array<number | string>;
  tableNumber: string;
  setTableNumber: Dispatch<SetStateAction<string>>;
  pagerNumber?: string;
  setPagerNumber?: Dispatch<SetStateAction<string>>;
  diningCourse?: string;
  setDiningCourse?: Dispatch<SetStateAction<any>>;
  guestCount?: number;
  setGuestCount?: Dispatch<SetStateAction<number>>;
  guestCheckPrintedAt?: string | null;
  setGuestCheckPrintedAt?: Dispatch<SetStateAction<string | null>>;
  orderType: string;
  setOrderType: Dispatch<SetStateAction<string>>;
  deliveryFeeMode: "freelance_courier" | "store_fleet";
  setDeliveryFeeMode: Dispatch<
    SetStateAction<"freelance_courier" | "store_fleet">
  >;
  deliveryRepId: string;
  setDeliveryRepId: Dispatch<SetStateAction<string>>;
  collectionStatus: string;
  setCollectionStatus: Dispatch<SetStateAction<string>>;
  quickAddCode: string;
  setQuickAddCode: Dispatch<SetStateAction<string>>;
  quickCustomerName: string;
  setQuickCustomerName: Dispatch<SetStateAction<string>>;
  quickCustomerPhone: string;
  setQuickCustomerPhone: Dispatch<SetStateAction<string>>;
  quickCustomerAddress: string;
  setQuickCustomerAddress: Dispatch<SetStateAction<string>>;
  scannerMessage: string;
  setScannerMessage: Dispatch<SetStateAction<string>>;
  setSubmitMessage: Dispatch<SetStateAction<string>>;
  lastAddedLineKey: string;
  setLastAddedLineKey: Dispatch<SetStateAction<string>>;
  setRecentProductIds: Dispatch<SetStateAction<string[]>>;
  setLastSale: Dispatch<SetStateAction<Sale | null>>;
  postSaleSaleKey: string;
  setPostSaleSaleKey: Dispatch<SetStateAction<string>>;
  terminalPaymentDetails?: {
    terminalId?: string;
    authCode?: string;
    approvedAmount?: number;
    rrn?: string;
    cardScheme?: string;
    cardLastFour?: string;
    provider?: string;
  } | null;
  setTerminalPaymentDetails?: Dispatch<SetStateAction<any>>;
  requestBarcodeFocus: () => void;
  lastSale: Sale | null;
  products: Product[];
  branches: Array<{ id: string | number }>;
  locations: Array<{ id: string | number }>;
  currentBranch: { id: string | number } | null;
  currentLocation: { id: string | number } | null;
  settings?: Partial<AppSettings> | null;
  totals: {
    discountValue: number;
    deliveryFee: number;
    taxRate: number;
    pricesIncludeTax: boolean;
    total: number;
    serviceCharge?: number;
    serviceChargePercent?: number;
    subTotal?: number;
  };
  paidAmount: number;
  hasOperationalSetup: boolean;
  hasCatalogReady: boolean;
  requiresCashierShift: boolean;
  ownOpenShift: { id: string | number } | null;
  hasCreditWithoutCustomer: boolean;
  hasZeroPriceLine: boolean;
  hasUnderpaidSale: boolean;
  // INV-REST-PAID-GATES-2 (R4-D, I27): the derived submit gate, wired
  // from usePosWorkspace — handleSubmit blocks on it with the hint
  // message instead of letting an unapproved discount/price or a
  // short payment reach the server.
  canSubmitSale: boolean;
  canSubmitHint: string;
  /** Waits for price-list pricing; anything but 'ready' stops the submit. */
  ensureListPricing?: () => Promise<ListPricingResult>;
  heldDrafts: HeldPosDraft[];
  quickCustomerMutation: {
    mutateAsync: (payload: {
      name: string;
      phone: string;
      address: string;
      balance: number;
      type: Customer["type"];
      creditLimit: number;
    }) => Promise<unknown>;
  };
  createSale: {
    mutateAsync: (payload: CreatePosSaleInput) => Promise<unknown>;
    isError?: boolean;
    isPending?: boolean;
    reset?: () => void;
  };
  saveHeldDraftMutation: {
    mutateAsync: (payload: unknown) => Promise<unknown>;
  };
  deleteHeldDraftMutation: {
    mutateAsync: (
      input: string | { draftId: string; recalled?: boolean },
    ) => Promise<unknown>;
  };
  clearHeldDraftsMutation: { mutateAsync: () => Promise<unknown> };
  discountAuthorizationMutation: {
    mutateAsync: (secret: string) => Promise<unknown>;
    isPending?: boolean;
  };
}

export {
  createPosWorkspaceBaseActions,
  createPosWorkspaceAsyncActions,
  createPosWorkspaceReceiptActions,
};
