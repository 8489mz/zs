/**
 * Narrow storefront door for the POS workspace (2026-12-20 closure pack).
 * Only the symbols POS needs, so importing the door never pulls the
 * storefront settings UI into the POS chunk.
 */
export { storefrontApi } from "./api/storefront.api";
export { ConvertDeliveryModal } from "./components/ConvertDeliveryModal";
export { loadOnlineOrderIntoPosCart } from "./lib/storefront-pos-loader";
export type { OnlineOrderRecord } from "./types/storefront.types";
