import { isPrintToggleOn } from "@/lib/pos-printing/shared";
import type { AppSettings } from "@/types/domain";

export function buildPrintToggleFormValues(settings: AppSettings) {
  return {
    printShowLogo: isPrintToggleOn(settings.printShowLogo, true),
    printShowDocumentType: isPrintToggleOn(
      settings.printShowDocumentType,
      true,
    ),
    printShowDocumentNumber: isPrintToggleOn(
      settings.printShowDocumentNumber,
      true,
    ),
    printShowOrderType: isPrintToggleOn(settings.printShowOrderType, true),
    printShowPhone: isPrintToggleOn(settings.printShowPhone, true),
    printShowAddress: isPrintToggleOn(settings.printShowAddress, true),
    printShowTaxNumber: isPrintToggleOn(settings.printShowTaxNumber, false),
    printShowCustomer: isPrintToggleOn(settings.printShowCustomer, true),
    printShowDeliveryCustomerDetails: isPrintToggleOn(
      settings.printShowDeliveryCustomerDetails,
      true,
    ),
    printShowCashier: isPrintToggleOn(settings.printShowCashier, true),
    printShowBranch: isPrintToggleOn(settings.printShowBranch, true),
    printShowLocation: isPrintToggleOn(settings.printShowLocation, true),
    printShowTax: isPrintToggleOn(settings.printShowTax, true),
    printShowPaymentMethod: isPrintToggleOn(
      settings.printShowPaymentMethod,
      true,
    ),
    printShowItemSummary: isPrintToggleOn(settings.printShowItemSummary, true),
    printShowItemCount: isPrintToggleOn(settings.printShowItemCount, true),
    printShowPiecesCount: isPrintToggleOn(settings.printShowPiecesCount, true),
    printShowPaymentBreakdown: isPrintToggleOn(
      settings.printShowPaymentBreakdown,
      true,
    ),
    printShowCustomerBalance: isPrintToggleOn(
      settings.printShowCustomerBalance,
      true,
    ),
    printShowDate: isPrintToggleOn(settings.printShowDate, true),
    printShowHijriDate: isPrintToggleOn(settings.printShowHijriDate, false),
    printShowItemOffers: isPrintToggleOn(settings.printShowItemOffers, true),
    printShowConsumerPriceOnReceipt: isPrintToggleOn(
      settings.printShowConsumerPriceOnReceipt,
      false,
    ),
    printShowDiscountBreakdown: isPrintToggleOn(
      settings.printShowDiscountBreakdown,
      true,
    ),
    printShowSavingsBanner: isPrintToggleOn(
      settings.printShowSavingsBanner,
      true,
    ),
    printShowInvoiceBarcode: isPrintToggleOn(
      settings.printShowInvoiceBarcode,
      true,
    ),
    printShowFooter: isPrintToggleOn(settings.printShowFooter, true),
    vanPrintShowCustomerBalance: isPrintToggleOn(
      settings.vanPrintShowCustomerBalance,
      true,
    ),
    vanPrintShowTransferNumbers: isPrintToggleOn(
      settings.vanPrintShowTransferNumbers,
      true,
    ),
    vanPrintShowCustomerAddress: isPrintToggleOn(
      settings.vanPrintShowCustomerAddress,
      true,
    ),
    vanPrintShowItemCount: isPrintToggleOn(
      settings.vanPrintShowItemCount,
      true,
    ),
    vanPrintShowRepVehicle: isPrintToggleOn(
      settings.vanPrintShowRepVehicle,
      true,
    ),
    vanPrintShowWarehouse: isPrintToggleOn(
      settings.vanPrintShowWarehouse,
      true,
    ),
    printCompactReceipt: isPrintToggleOn(settings.printCompactReceipt, true),
    posReceiptTheme: settings.posReceiptTheme || "classic",
    printNumberFormat:
      settings.printNumberFormat === "english" ? "english" : "arabic",
    printDualReceiptForOnlineDelivery: Boolean(
      settings.printDualReceiptForOnlineDelivery,
    ),
  } as const;
}
