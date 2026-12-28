import { DECIMAL_INPUT_ERROR, parseDecimalInput } from '@/shared/ui/decimal-input';
import { useTranslation } from 'react-i18next';
import { storeVanGps } from '@/features/delivery-reps/utils/van-gps-cache';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { CheckCircleIcon, SlidersIcon } from '@/shared/components/icons/AppIcons';
import { VanSignaturePadModal, RecipientSignatureData } from './VanSignaturePadModal';
import { VanCheckoutCustomerHeader } from './van-sale-checkout/VanCheckoutCustomerHeader';
import { VanCheckoutItemsPreview } from './van-sale-checkout/VanCheckoutItemsPreview';
import { VanCheckoutValidationBanner } from './van-sale-checkout/VanCheckoutValidationBanner';
import { VanCheckoutPaymentSelector } from './van-sale-checkout/VanCheckoutPaymentSelector';
import { VanCheckoutWalletCard } from './van-sale-checkout/VanCheckoutWalletCard';
import { VanCheckoutPaymentBody } from './van-sale-checkout/VanCheckoutPaymentBody';
import { VanCheckoutGateAlert } from './van-sale-checkout/VanCheckoutGateAlert';
import { VanCheckoutOperationalCard } from './van-sale-checkout/VanCheckoutOperationalCard';
import { applyVanTax, roundMoney } from '../utils/van-money.utils';
import { vanCustomerWouldExceedCredit } from '../utils/van-customer-credit';

export type VanPaymentMethod = 'cash' | 'credit' | 'card' | 'split' | 'instapay' | 'vodafone_cash';

export interface VanSaleCheckoutModalProps {
  open: boolean;
  onClose: () => void;
  cartTotal: number;
  cartSubtotal?: number;
  cartDiscount?: number;
  // The same basket at credit-term prices: a credit or partial sale
  // charges it for the whole invoice. Absent: one price set, as before.
  creditSale?: { cart: NonNullable<VanSaleCheckoutModalProps['cart']>; total: number };
  cartItemsCount: number;
  cartTotalPieces: number;
  cart?: Array<{
    productId: number;
    name: string;
    qty: number;
    unitPrice: number;
    unitName?: string;
    isBonus?: boolean;
    bonusReason?: string;
    originalPrice?: number;
    lineDiscount?: number;
    // Smart-discount cost floor (preview only, never displayed):
    // frozen cost per charged unit from the rep inventory payload;
    // the server re-judges with its own cost.
    costPrice?: number;
  }>;
  customer?: {
    id: number;
    name: string;
    phone?: string;
    balance: number;
    availableCredit?: number | null;
    creditLimit?: number;
    creditUnlimited?: boolean;
    customerCode?: string;
    route?: string;
  } | null;
  newCustomerName?: string;
  cartonsCount: string;
  onCartonsCountChange: (count: string) => void;
  deliveryProofPhoto: string;
  onDeliveryProofPhotoChange: (photo: string) => void;
  notes?: string;
  onNotesChange?: (notes: string) => void;
  isSubmitting: boolean;
  // INV-VAN-CHECKOUT-DISCOUNT-PERMISSION: the discount section renders
  // only when the rep's can_give_discount flag is on; absent/false hides
  // it (fail closed, matching the server gate).
  canGiveDiscount?: boolean;
  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the invoice discount is
  // a per-rep permission (can_give_invoice_discount, set at rep
  // creation) — a per-line-only rep never sees this section — and
  // the tenant cap % (default 5): the section hides at cap 0 and
  // the quick chips never offer a % above the cap.
  canGiveInvoiceDiscount?: boolean;
  discountCapPercent?: number;
  // True when the cart promotion evaluation shows an active BOGO —
  // only then may a bonus line sell (owner decision 2026-12-23: free
  // goods only via a manager-defined promotion; the only supervisor
  // PIN in van selling is the smart-discount gate below).
  hasActiveBogoPromotion?: boolean;
  systemCashDiscountPercent?: number;
  // INV-VAN-TAX-CASH-PAID-TOTAL: tenant tax from the active-trip
  // response — the checkout charges and declares the tax-inclusive
  // total (exclusive adds tax on top, inclusive keeps the total).
  taxRate?: number;
  taxMode?: 'inclusive' | 'exclusive';
  onConfirmCheckout: (data: {
    paymentMethod: VanPaymentMethod;
    paidAmount?: number;
    cashDiscountAmount?: number;
    notes?: string;
    cartonsCount?: number;
    deliveryProofPhoto?: string;
    geofenceWarning?: string;
    transferReference?: string;
    transferReceiptUrl?: string;
    recipientName?: string;
    recipientPhone?: string;
    recipientRole?: string;
    recipientSignature?: string;
    autoShareWhatsApp?: boolean;
    // Smart-discount gate only: sent solely when the discount is
    // above the cap % or below an item's allowed limit and the rep
    // entered the supervisor code. Verified online, never stored.
    supervisorOverridePin?: string;
  }) => void;
}

function calculateHaversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function parseCustomerCoords(c: any): { lat: number; lng: number } | null {
  if (!c) return null;
  if (c.lat && c.lng && Number.isFinite(Number(c.lat))) {
    return { lat: Number(c.lat), lng: Number(c.lng) };
  }
  let meta: any = c.metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch {}
  }
  if (meta) {
    const lat = Number(meta.gps_lat ?? meta.lat ?? meta.latitude);
    const lng = Number(meta.gps_lng ?? meta.lng ?? meta.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && (Math.abs(lat) > 0.0001 || Math.abs(lng) > 0.0001)) {
      return { lat, lng };
    }
  }
  const url = String(c.locationUrl || meta?.location_url || meta?.locationUrl || meta?.google_maps_url || '').trim();
  if (url) {
    const atMatch = url.match(/@(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
    if (atMatch) return { lat: Number(atMatch[1]), lng: Number(atMatch[2]) };
    const qMatch = url.match(/(?:[?&](?:q|query|ll|center|daddr)=)(-?\d+(?:\.\d+)?)\s*(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i);
    if (qMatch) return { lat: Number(qMatch[1]), lng: Number(qMatch[2]) };
    const bangMatch = url.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
    if (bangMatch) return { lat: Number(bangMatch[1]), lng: Number(bangMatch[2]) };
  }
  return null;
}

export const VanSaleCheckoutModal: React.FC<VanSaleCheckoutModalProps> = ({
  open,
  onClose,
  cartTotal,
  cartSubtotal: _cartSubtotal,
  cartDiscount: _cartDiscount,
  creditSale,
  cartItemsCount,
  cartTotalPieces,
  cart,
  customer,
  newCustomerName,
  cartonsCount,
  onCartonsCountChange,
  deliveryProofPhoto,
  onDeliveryProofPhotoChange,
  notes: propNotes = '',
  onNotesChange,
  isSubmitting,
  canGiveDiscount,
  canGiveInvoiceDiscount,
  discountCapPercent,
  hasActiveBogoPromotion = false,
  systemCashDiscountPercent = 0,
  taxRate = 0,
  taxMode = 'exclusive',
  onConfirmCheckout,
}) => {
  const { t } = useTranslation();
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'credit' | 'card' | 'instapay' | 'vodafone_cash'>('cash');
  const [cashInput, setCashInput] = useState<string>(cartTotal.toFixed(2));
  const [cashDiscountAmount, setCashDiscountAmount] = useState<number>(0);
  const [showCashDiscount, setShowCashDiscount] = useState<boolean>(false);
  const [showItemsPreview, setShowItemsPreview] = useState<boolean>(false);
  const [localNotes, setLocalNotes] = useState<string>(propNotes);
  const [validationError, setValidationError] = useState<string>('');
  const [showSignaturePad, setShowSignaturePad] = useState<boolean>(false);
  const [isDrawing, setIsDrawing] = useState<boolean>(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [isGeofenceViolation, setIsGeofenceViolation] = useState<boolean>(false);
  const [geofenceDistance, setGeofenceDistance] = useState<number | null>(null);
  const [transferReference, setTransferReference] = useState<string>('');
  const [transferReceiptUrl, setTransferReceiptUrl] = useState<string>('');
  const [walletType, setWalletType] = useState<'instapay' | 'vodafone_cash'>('instapay');
  const [recipientSignatureData, setRecipientSignatureData] = useState<RecipientSignatureData | null>(null);
  const [showSignatureModal, setShowSignatureModal] = useState<boolean>(false);
  // INV-VAN-WHATSAPP-SHARE-OPT-IN: opt-in only — the receipt is shared
  // only when the rep ticks the box for this sale. It used to default ON
  // whenever the customer had a phone, opening an unprompted WhatsApp
  // tab per issued invoice.
  const [autoShareWhatsApp, setAutoShareWhatsApp] = useState<boolean>(false);
  const [supervisorPin, setSupervisorPin] = useState<string>('');

  useEffect(() => {
    if (open) {
      const initSysDisc =
        systemCashDiscountPercent > 0 && cartTotal > 0
          ? roundMoney(cartTotal * (systemCashDiscountPercent / 100))
          : 0;
      const initNet = Math.max(0, roundMoney(cartTotal - (initSysDisc > 0 && initSysDisc < cartTotal ? initSysDisc : 0)));
      setCashInput(applyVanTax(initNet, taxRate, taxMode).total.toFixed(2));
      setCashDiscountAmount(0);
      setShowCashDiscount(false);
      setShowItemsPreview(false);
      setPaymentMethod('cash');
      setValidationError('');
      setLocalNotes(propNotes);
      setShowSignaturePad(false);
      setIsDrawing(false);
      setIsGeofenceViolation(false);
      setGeofenceDistance(null);
      setTransferReference('');
      setTransferReceiptUrl('');
      setWalletType('instapay');
      setRecipientSignatureData(null);
      setShowSignatureModal(false);
      // INV-VAN-WHATSAPP-SHARE-OPT-IN: the modal stays mounted across
      // opens, so the opt-in must be reset per sale — otherwise a rep
      // who ticks it once keeps auto-sharing for every later sale.
      setAutoShareWhatsApp(false);
      setSupervisorPin('');

      const custCoords = parseCustomerCoords(customer);
      if (typeof navigator !== 'undefined' && navigator.geolocation) {
        const applyPos = (pos: GeolocationPosition) => {
          const dLat = pos.coords.latitude;
          const dLng = pos.coords.longitude;
          storeVanGps(dLat, dLng);
          if (custCoords) {
            const dist = calculateHaversineDistanceMeters(dLat, dLng, custCoords.lat, custCoords.lng);
            setGeofenceDistance(Math.round(dist));
            if (dist > 200) {
              setIsGeofenceViolation(true);
            }
          }
        };
        // INV-VAN-GPS-SUNMI-LOW-ACCURACY-FIRST: low accuracy first indoors.
        navigator.geolocation.getCurrentPosition(
          applyPos,
          () => {
            navigator.geolocation.getCurrentPosition(
              applyPos,
              () => {},
              { timeout: 3500, enableHighAccuracy: true, maximumAge: 120000 },
            );
          },
          { timeout: 3500, enableHighAccuracy: false, maximumAge: 120000 },
        );
      }
    }
  }, [open, cartTotal, propNotes, customer, systemCashDiscountPercent, taxRate, taxMode]);

  const handleStartDraw = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    ctx.beginPath();
    ctx.moveTo((e.clientX - rect.left) * scaleX, (e.clientY - rect.top) * scaleY);
    setIsDrawing(true);
  };

  const handleDraw = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawing) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#0f172a';
    ctx.lineTo((e.clientX - rect.left) * scaleX, (e.clientY - rect.top) * scaleY);
    ctx.stroke();
  };

  const handleEndDraw = () => {
    if (!isDrawing) return;
    setIsDrawing(false);
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const dataUrl = canvas.toDataURL('image/png');
      onDeliveryProofPhotoChange(dataUrl);
    } catch {}
  };

  const clearCanvasSignature = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    onDeliveryProofPhotoChange('');
  };

  const hasCustomer = Boolean(customer?.id || (newCustomerName && newCustomerName.trim()));
  const customerDisplayName = customer?.name || newCustomerName || 'عميل نقدي عام';

  const cashPaid = useMemo(() => {
    const parsed = parseDecimalInput(cashInput);
    const val = parsed.ok && parsed.value != null ? parsed.value : NaN;
    return isNaN(val) || val < 0 ? 0 : val;
  }, [cashInput]);

  // Cash-terms figures. They alone decide whether the typed amount is
  // a partial payment, and they are what card and wallets charge.
  const cashAfterRepDiscount = useMemo(() => {
    return Math.max(0, roundMoney(cartTotal - cashDiscountAmount));
  }, [cartTotal, cashDiscountAmount]);

  const eligibleSystemCashDiscount = useMemo(() => {
    if (paymentMethod !== 'cash' || !(systemCashDiscountPercent > 0) || !(cashAfterRepDiscount > 0)) return 0;
    const computed = roundMoney(cashAfterRepDiscount * (systemCashDiscountPercent / 100));
    return computed > 0 && computed < cashAfterRepDiscount ? computed : 0;
  }, [paymentMethod, systemCashDiscountPercent, cashAfterRepDiscount]);

  // INV-VAN-TAX-CASH-PAID-TOTAL: every due below is the tax-inclusive
  // amount the customer pays or owes — tax resolves on the final net
  // base (after rep + system cash discounts), exactly as the server
  // gates the paidAmount declaration.
  const cashTermsDue = useMemo(
    () => applyVanTax(cashAfterRepDiscount, taxRate, taxMode),
    [cashAfterRepDiscount, taxRate, taxMode],
  );

  const fullCashTax = useMemo(
    () => applyVanTax(Math.max(0, roundMoney(cashAfterRepDiscount - eligibleSystemCashDiscount)), taxRate, taxMode),
    [cashAfterRepDiscount, eligibleSystemCashDiscount, taxRate, taxMode],
  );

  const fullCashNetDue = fullCashTax.total;

  const isActuallySplit = useMemo(() => {
    return paymentMethod === 'cash' && cashPaid > 0 && cashPaid < fullCashNetDue - 0.001;
  }, [paymentMethod, cashPaid, fullCashNetDue]);

  // Credit and partial sales charge the credit-term basket.
  const onCreditTerms = paymentMethod === 'credit' || isActuallySplit;
  const saleCart = onCreditTerms && creditSale ? creditSale.cart : cart;
  const saleTotal = onCreditTerms && creditSale ? creditSale.total : cartTotal;
  const dueAfterRepDiscount = useMemo(
    () => applyVanTax(Math.max(0, roundMoney(saleTotal - cashDiscountAmount)), taxRate, taxMode),
    [saleTotal, cashDiscountAmount, taxRate, taxMode],
  );

  const systemCashDiscountAmount = useMemo(() => {
    return paymentMethod === 'cash' && !isActuallySplit ? eligibleSystemCashDiscount : 0;
  }, [paymentMethod, isActuallySplit, eligibleSystemCashDiscount]);

  const netCashDue = useMemo(() => {
    return paymentMethod === 'cash' && !isActuallySplit ? fullCashNetDue : dueAfterRepDiscount.total;
  }, [paymentMethod, isActuallySplit, fullCashNetDue, dueAfterRepDiscount]);

  const changeDue = useMemo(() => {
    if (paymentMethod !== 'cash' || isActuallySplit) return 0;
    return Math.max(0, roundMoney(cashPaid - fullCashNetDue));
  }, [paymentMethod, isActuallySplit, cashPaid, fullCashNetDue]);

  const splitCreditDebt = useMemo(() => {
    if (paymentMethod === 'credit') return dueAfterRepDiscount.total;
    if (paymentMethod === 'cash' && isActuallySplit) {
      return Math.max(0, roundMoney(dueAfterRepDiscount.total - cashPaid));
    }
    return 0;
  }, [paymentMethod, isActuallySplit, cashPaid, dueAfterRepDiscount]);

  const customerBalanceAfter = useMemo(() => {
    // Cross-rep privacy: displayed against the rep's OWN share
    // only; the ceiling itself is judged on availableCredit and
    // finally by the server on the total.
    const curBal = customer ? Number(customer.balance || 0) : 0;
    if (paymentMethod === 'credit') {
      return curBal + dueAfterRepDiscount.total;
    }
    if (paymentMethod === 'cash' && isActuallySplit) {
      return curBal + splitCreditDebt;
    }
    return curBal;
  }, [customer, paymentMethod, dueAfterRepDiscount, isActuallySplit, splitCreditDebt]);

  const isCreditOrSplitDebt = useMemo(() => {
    return paymentMethod === 'credit' || isActuallySplit;
  }, [paymentMethod, isActuallySplit]);

  const isCreditExceeded = useMemo(() => {
    if (!isCreditOrSplitDebt || !customer) return false;
    const additional =
      paymentMethod === 'credit' ? dueAfterRepDiscount.total : isActuallySplit ? splitCreditDebt : 0;
    return vanCustomerWouldExceedCredit(customer, additional);
  }, [isCreditOrSplitDebt, customer, paymentMethod, dueAfterRepDiscount, isActuallySplit, splitCreditDebt]);

  const isCardPayment = paymentMethod === 'card';
  const isElectronicWalletPayment = paymentMethod === 'instapay' || paymentMethod === 'vodafone_cash';

  const combinedDiscountPercent = useMemo(() => {
    const lines = saleCart || [];
    const gross = lines.reduce((sum, c) => sum + (c.isBonus ? 0 : c.qty * c.unitPrice), 0);
    const lineDiscounts = lines.reduce((sum, c) => sum + (c.isBonus ? 0 : Number(c.lineDiscount || 0)), 0);
    return gross > 0 ? ((lineDiscounts + cashDiscountAmount) / gross) * 100 : 0;
  }, [saleCart, cashDiscountAmount]);

  // The cap binds per line AND combined (server gate mirrors this:
  // assertLineWithinCap + assertCombinedWithinCap). The breach
  // carries WHICH one fired so the message never claims a combined
  // 4.57% exceeded a 5% cap when one line at 10% was the trigger
  // (Emad live 2026-12-26, INV-VAN-DISCOUNT-CAP-MESSAGE-NAMES-LINE).
  const discountCapBreach = useMemo(() => {
    const effectiveCap = discountCapPercent ?? 5;
    const lines = saleCart || [];
    const grossBeforeLineDiscounts = lines.reduce((sum, c) => sum + (c.isBonus ? 0 : c.qty * c.unitPrice), 0);
    const lineDiscountsSum = lines.reduce((sum, c) => sum + (c.isBonus ? 0 : Number(c.lineDiscount || 0)), 0);
    const combinedPct =
      grossBeforeLineDiscounts > 0 ? ((lineDiscountsSum + cashDiscountAmount) / grossBeforeLineDiscounts) * 100 : 0;
    if (combinedPct > effectiveCap + 0.001) {
      return {
        kind: 'combined' as const,
        percent: combinedPct,
        maxAllowedAmount: (effectiveCap / 100) * grossBeforeLineDiscounts,
      };
    }
    let worst: { kind: 'line'; name: string; percent: number; maxAllowedAmount: number } | null = null;
    for (const c of lines) {
      if (c.isBonus) continue;
      const lineGross = c.qty * c.unitPrice;
      const ld = Number(c.lineDiscount || 0);
      if (lineGross <= 0 || ld <= 0) continue;
      const pct = (ld / lineGross) * 100;
      if (pct > effectiveCap + 0.001 && (!worst || pct > worst.percent)) {
        worst = { kind: 'line', name: c.name, percent: pct, maxAllowedAmount: (effectiveCap / 100) * lineGross };
      }
    }
    return worst;
  }, [saleCart, cashDiscountAmount, discountCapPercent]);

  const isDiscountAboveCap = discountCapBreach !== null;

  const discountCapMessage = discountCapBreach
    ? discountCapBreach.kind === 'line'
      ? `الخصم على الصنف "${discountCapBreach.name}" (${discountCapBreach.percent.toFixed(2)}%) عدى الحد المسموح للمندوب (${discountCapPercent ?? 5}%) — السقف على كل صنف لوحده وعلى إجمالي الفاتورة، وأقصى خصم مسموح على الصنف ده ${discountCapBreach.maxAllowedAmount.toFixed(2)} ج.م. يا تقلّل الخصم لحد الحد ده، يا تدخّل كود المشرف (تاخده منه بالتليفون)، أو المشرف يرفع سقف الخصم من الإعدادات.`
      : `الخصم (${combinedDiscountPercent.toFixed(2)}%) عدى الحد المسموح للمندوب (${discountCapPercent ?? 5}%) — أقصى خصم مسموح على الفاتورة دي ${discountCapBreach.maxAllowedAmount.toFixed(2)} ج.م. يا تقلّل الخصم لحد الحد ده، يا تدخّل كود المشرف (تاخده منه بالتليفون)، أو المشرف يرفع سقف الخصم من الإعدادات.`
    : '';

  // Smart-discount cost floor preview: a rep discount (line +
  // allocated invoice share) pushing a line net below its frozen
  // cost needs the supervisor code, exactly like the cap. Cost is
  // judged silently — the rep only sees "above the item's allowed
  // limit", never cost or margin. Absent cost data (old snapshot)
  // previews nothing; the server stays the authority.
  const isDiscountBelowItemLimit = useMemo(() => {
    const lines = (saleCart || []).filter((c) => !c.isBonus && c.qty > 0);
    const cartNet = lines.reduce(
      (sum, c) => sum + Math.max(0, c.qty * c.unitPrice - Number(c.lineDiscount || 0)),
      0,
    );
    return lines.some((c) => {
      const cost = Number(c.costPrice || 0);
      if (!(cost > 0)) return false;
      const lineNet = Math.max(0, c.qty * c.unitPrice - Number(c.lineDiscount || 0));
      const invoiceShare =
        cashDiscountAmount > 0 && cartNet > 0 ? (cashDiscountAmount * lineNet) / cartNet : 0;
      const repDiscount = Number(c.lineDiscount || 0) + invoiceShare;
      return repDiscount > 0 && lineNet - invoiceShare + 0.001 < cost * c.qty;
    });
  }, [saleCart, cashDiscountAmount]);

  const needsSupervisorPin = isDiscountAboveCap || isDiscountBelowItemLimit;

  const isGeofenceWarning = useMemo(() => {
    return isGeofenceViolation && isCreditOrSplitDebt;
  }, [isGeofenceViolation, isCreditOrSplitDebt]);

  const hasBonusItems = useMemo(() => {
    return Boolean(cart && cart.some((c) => c.isBonus));
  }, [cart]);

  const handlePhotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        onDeliveryProofPhotoChange(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const hasInvalidDecimal =
    !parseDecimalInput(cashInput).ok ||
    !Number.isFinite(cashDiscountAmount) ||
    (saleCart || []).some(
      (c) => c.lineDiscount != null && !Number.isFinite(c.lineDiscount),
    );

  const handleConfirm = () => {
    if (isSubmitting) return;
    if (hasInvalidDecimal) {
      setValidationError(DECIMAL_INPUT_ERROR);
      return;
    }
    setValidationError('');

    // INV-VAN-ZERO-TOTAL-SALE-BLOCK: a 0-total sale — every line
    // bonus, or the charged lines discounted to nothing — never
    // reaches the server from this modal. The tab submit is
    // disabled for the same cart (sale-checkout.tsx); this is the
    // second layer for any path that opens the modal directly. The
    // backend bonus gate refuses a bonus-only sale the same way.
    const hasChargedLine = (saleCart || []).some((c) => !c.isBonus && c.qty > 0 && c.unitPrice > 0);
    const isZeroTotalSale = saleTotal <= 0 || (saleCart !== undefined && saleCart.length > 0 && !hasChargedLine);
    if (isZeroTotalSale) {
      setValidationError('إجمالي الفاتورة 0.00 ج.م — الفاتورة بونص بالكامل بلا أصناف مدفوعة. أضف صنفاً مدفوعاً قبل إتمام البيع.');
      return;
    }

    const finalMethod: VanPaymentMethod = isActuallySplit ? 'split' : paymentMethod;

    if (finalMethod === 'credit' && !hasCustomer) {
      setValidationError('البيع الآجل يتطلب تحديد العميل لتسجيل المديونية على حسابه.');
      return;
    }

    // A credit-term total below the cash total: an amount between the two
    // is short for cash and leaves nothing to put on credit.
    if (finalMethod === 'split' && cashPaid >= dueAfterRepDiscount.total - 0.001) {
      setValidationError(
        `المبلغ المستلم أقل من إجمالي النقدي (${fullCashNetDue.toFixed(2)}) ويغطي إجمالي الآجل (${dueAfterRepDiscount.total.toFixed(2)}). حصّل إجمالي النقدي كاملاً، أو أدخل مبلغاً أقل من إجمالي الآجل ليكون سداداً جزئياً.`,
      );
      return;
    }

    if (finalMethod === 'split' && !hasCustomer) {
      setValidationError('المبلغ المدفوع أقل من إجمالي الفاتورة، ويتطلب ترحيل المتبقي آجل تحديد العميل.');
      return;
    }

    if (paymentMethod === 'cash' && cashPaid <= 0) {
      setValidationError('المبلغ المدفوع 0.00 ج.م. يرجى إدخال المبلغ المستلم، أو اختيار "آجل بالكامل" إن لم يسدد العميل.');
      return;
    }

    // Owner decisions 2026-12-23/24: the supervisor PIN exists for
    // the smart-discount gate only (above cap % / below an item's
    // allowed limit — two options: code by phone, or reduce).
    // Credit over ceiling and bonus outside BOGO stay hard blocks,
    // geofence warns and logs. Transfer reference is OPTIONAL
    // (owner decision 2026-12-24) — card/wallet never block on it.
    if (isCreditExceeded) {
      setValidationError('العميل عدى سقف الائتمان، فالبيع الآجل مقفول. ارجع للشركة أو حصّل منه الأول، أو بيع نقدي. رفع السقف من إعدادات الشركة.');
      return;
    }

    if (needsSupervisorPin && !supervisorPin.trim()) {
      setValidationError(
        isDiscountAboveCap
          ? discountCapMessage
          : 'الخصم عدى الحد المسموح لصنف في الفاتورة. يا تدخّل كود المشرف (تاخده منه بالتليفون) يا تقلّل الخصم عشان الفاتورة تعدي.',
      );
      return;
    }

    if (hasBonusItems && !hasActiveBogoPromotion) {
      setValidationError('البونص المجاني مسموح بس ضمن عرض BOGO مفعّل من الإدارة. شيل أصناف البونص أو فعّل العرض من الإدارة.');
      return;
    }

    const resolvedMethod = isElectronicWalletPayment
      ? paymentMethod
      : finalMethod;

    onConfirmCheckout({
      paymentMethod: resolvedMethod,
      paidAmount: isElectronicWalletPayment
        ? dueAfterRepDiscount.total
        : (finalMethod === 'cash'
          ? fullCashNetDue
          : (finalMethod === 'split' ? cashPaid : (finalMethod === 'card' ? dueAfterRepDiscount.total : 0))),
      cashDiscountAmount: cashDiscountAmount > 0 ? cashDiscountAmount : undefined,
      notes: localNotes,
      cartonsCount: Number(cartonsCount) || undefined,
      deliveryProofPhoto: deliveryProofPhoto || undefined,
      geofenceWarning: isGeofenceWarning
        ? `بيع آجل خارج نطاق موقع العميل (المسافة: ${geofenceDistance} متر، المسموح 200م) — تحذير مسجل بدون قفل`
        : undefined,
      transferReference: (isCardPayment || isElectronicWalletPayment) && transferReference.trim() ? transferReference.trim() : undefined,
      transferReceiptUrl: transferReceiptUrl.trim() || undefined,
      recipientName: recipientSignatureData?.recipientName || undefined,
      recipientPhone: recipientSignatureData?.recipientPhone || undefined,
      recipientRole: recipientSignatureData?.recipientRole || undefined,
      recipientSignature: recipientSignatureData?.recipientSignature || undefined,
      autoShareWhatsApp,
      // Sent only while a smart-discount gate is actually triggered:
      // a code typed then made unnecessary by reducing the discount
      // never leaves the device.
      supervisorOverridePin: needsSupervisorPin ? supervisorPin.trim() : undefined,
    });
  };

  return (
    <StandardDialog
      open={open}
      onClose={onClose}
      title={t('delivery_reps.van_sale_checkout_modal.s0', "إتمام الفاتورة والسداد الميداني")}
      subtitle={t('delivery_reps.van_sale_checkout_modal.s1', "تأكيد طريقة الدفع وإصدار الفاتورة فورياً")}
      badge={t('delivery_reps.van_sale_checkout_modal.s2', "نقطة توزيع الفان")}
      compact={true}
      width="min(500px, 96vw)"
      bodyStyle={{ padding: '4px 6px' }}
      footer={
        <div
          dir="rtl"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
            gap: '8px',
          }}
        >
          <Button
            type="button"
            variant="secondary"
            onClick={onClose}
            disabled={isSubmitting}
            style={{
              height: '38px',
              fontSize: '12px',
              fontWeight: 700,
              padding: '0 14px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              border: '1px solid #cbd5e1',
              backgroundColor: '#ffffff',
              color: '#475569',
              whiteSpace: 'nowrap',
              borderRadius: '8px',
            }}
          >
            <SlidersIcon size={14} color="#475569" />
            <span>{t('delivery_reps.van_sale_checkout_modal.s3', "تعديل السلة")}</span>
          </Button>

          <Button
            type="button"
            variant="primary"
            onClick={handleConfirm}
            disabled={isSubmitting || hasInvalidDecimal}
            style={{
              flex: 1,
              height: '38px',
              backgroundColor: '#170e5e',
              color: '#ffffff',
              fontSize: '13px',
              fontWeight: 800,
              padding: '0 14px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              boxShadow: '0 2px 6px rgba(23, 14, 94, 0.2)',
              borderRadius: '8px',
              whiteSpace: 'nowrap',
            }}
          >
            <CheckCircleIcon size={15} color="#ffffff" />
            <span>{isSubmitting ? t('delivery_reps.van_sale_checkout_modal.s4', "جاري الإصدار...") : t('delivery_reps.van_sale_checkout_modal.s5', "تأكيد وإصدار الفاتورة")}</span>
          </Button>
        </div>
      }
    >
      <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
        <VanCheckoutCustomerHeader
          t={t}
          customerDisplayName={customerDisplayName}
          customer={customer}
          cartTotal={saleTotal}
          />

        <VanCheckoutItemsPreview
          cart={saleCart}
          setShowItemsPreview={setShowItemsPreview}
          t={t}
          cartItemsCount={cartItemsCount}
          cartTotalPieces={cartTotalPieces}
          showItemsPreview={showItemsPreview}
          />

        <VanCheckoutValidationBanner
          validationError={validationError}
          />

        <VanCheckoutPaymentSelector
          setPaymentMethod={setPaymentMethod}
          setCashInput={setCashInput}
          cartTotal={fullCashNetDue}
          setValidationError={setValidationError}
          paymentMethod={paymentMethod}
          t={t}
          walletType={walletType}
          />

        <VanCheckoutWalletCard
          paymentMethod={paymentMethod}
          t={t}
          cartTotal={cashTermsDue.total}
          setPaymentMethod={setPaymentMethod}
          setWalletType={setWalletType}
          transferReference={transferReference}
          setTransferReference={setTransferReference}
          setValidationError={setValidationError}
          />

        {onCreditTerms && creditSale && Math.abs(creditSale.total - cartTotal) > 0.001 && (
          <div role="status" style={{ backgroundColor: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: '6px', padding: '6px 10px', fontSize: '11.5px', fontWeight: 700, color: '#5b21b6' }}>
            سعر الآجل مطبق على الفاتورة كلها: {dueAfterRepDiscount.total.toFixed(2)} بدل {cashTermsDue.total.toFixed(2)}
          </div>
        )}

        <VanCheckoutPaymentBody
          paymentMethod={paymentMethod}
          t={t}
          cashInput={cashInput}
          setCashInput={setCashInput}
          netCashDue={netCashDue}
          isActuallySplit={isActuallySplit}
          splitCreditDebt={splitCreditDebt}
          changeDue={changeDue}
          canGiveDiscount={canGiveDiscount}
          canGiveInvoiceDiscount={canGiveInvoiceDiscount}
          discountCapPercent={discountCapPercent}
          systemCashDiscountPercent={systemCashDiscountPercent}
          systemCashDiscountAmount={systemCashDiscountAmount}
          showCashDiscount={showCashDiscount}
          cashDiscountAmount={cashDiscountAmount}
          setShowCashDiscount={setShowCashDiscount}
          cartTotal={saleTotal}
          cashTotal={cartTotal}
          cashDue={fullCashNetDue}
          keepTypedCash={isActuallySplit && creditSale !== undefined}
          setCashDiscountAmount={setCashDiscountAmount}
          hasCustomer={hasCustomer}
          customerBalanceAfter={customerBalanceAfter}
          taxRate={taxRate}
          taxMode={taxMode}
          taxAmount={paymentMethod === 'cash' && !isActuallySplit ? fullCashTax.taxAmount : dueAfterRepDiscount.taxAmount}
          dueTotal={paymentMethod === 'cash' && !isActuallySplit ? fullCashNetDue : dueAfterRepDiscount.total}
          />

        <VanCheckoutGateAlert
          isCreditExceeded={isCreditExceeded}
          isDiscountAboveCap={isDiscountAboveCap}
          isDiscountBelowItemLimit={isDiscountBelowItemLimit}
          discountCapPercent={discountCapPercent}
          combinedDiscountPercent={combinedDiscountPercent}
          aboveCapLine={
            discountCapBreach?.kind === 'line'
              ? {
                  name: discountCapBreach.name,
                  percent: discountCapBreach.percent,
                  maxAllowedAmount: discountCapBreach.maxAllowedAmount,
                }
              : null
          }
          combinedMaxAllowedAmount={
            discountCapBreach?.kind === 'combined' ? discountCapBreach.maxAllowedAmount : undefined
          }
          hasBonusItems={hasBonusItems}
          hasActiveBogoPromotion={hasActiveBogoPromotion}
          isGeofenceWarning={isGeofenceWarning}
          geofenceDistance={geofenceDistance}
          />

        {needsSupervisorPin && (
          <div
            style={{
              backgroundColor: '#fff7ed',
              border: '1px solid #fdba74',
              borderRadius: '7px',
              padding: '8px 10px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            }}
          >
            <label
              htmlFor="van-supervisor-pin"
              style={{ color: '#c2410c', fontWeight: 800, fontSize: '12px' }}
            >
              كود المشرف (PIN) — كلّم المشرف وخد الكود منه بالتليفون، أو قلّل الخصم
            </label>
            <input
              id="van-supervisor-pin"
              type="password"
              inputMode="numeric"
              autoComplete="new-password"
              value={supervisorPin}
              onChange={(e) => {
                setSupervisorPin(e.target.value);
                setValidationError('');
              }}
              placeholder="كود المشرف PIN"
              style={{
                height: '38px',
                borderRadius: '7px',
                border: '1px solid #fdba74',
                padding: '0 10px',
                fontSize: '14px',
                fontWeight: 700,
                textAlign: 'center',
                letterSpacing: '2px',
              }} data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
            <span style={{ color: '#9a3412', fontSize: '11px', fontWeight: 600 }}>
              الكود بيتحقق منه على السيرفر ومش بيتحفظ على الجهاز — اعتماد الخصم فوق الحد محتاج إنترنت، ولو مفيش اتصال قلّل الخصم.
            </span>
          </div>
        )}

        <VanCheckoutOperationalCard
          t={t}
          cartonsCount={cartonsCount}
          onCartonsCountChange={onCartonsCountChange}
          deliveryProofPhoto={deliveryProofPhoto}
          onDeliveryProofPhotoChange={onDeliveryProofPhotoChange}
          clearCanvasSignature={clearCanvasSignature}
          handlePhotoUpload={handlePhotoUpload}
          recipientSignatureData={recipientSignatureData}
          setShowSignatureModal={setShowSignatureModal}
          isCreditOrSplitDebt={isCreditOrSplitDebt}
          localNotes={localNotes}
          setLocalNotes={setLocalNotes}
          onNotesChange={onNotesChange}
          autoShareWhatsApp={autoShareWhatsApp}
          setAutoShareWhatsApp={setAutoShareWhatsApp}
          showSignaturePad={showSignaturePad}
          canvasRef={canvasRef}
          handleStartDraw={handleStartDraw}
          handleDraw={handleDraw}
          handleEndDraw={handleEndDraw}
          />
      </div>

      {showSignatureModal && (
        <VanSignaturePadModal
          open={showSignatureModal}
          onClose={() => setShowSignatureModal(false)}
          customerName={customerDisplayName}
          totalAmount={dueAfterRepDiscount.total}
          initialData={recipientSignatureData || undefined}
          onConfirm={(sigData) => {
            setRecipientSignatureData(sigData);
            onDeliveryProofPhotoChange(sigData.recipientSignature);
            setShowSignatureModal(false);
          }}
        />
      )}
    </StandardDialog>
  );
};
