/**
 * Z-Pay Multi-Channel Smart Payment Hub QR Engine
 * Generates dynamic, standardized QR payloads and crisp SVGs for:
 * 1. InstaPay Dynamic QR (IPA, Amount, Reference)
 * 2. Meeza Digital & Mobile Wallets (Vodafone Cash, Orange, Etisalat, WE)
 * 3. Hosted Payment Links / Scan-to-Pay (Card & Apple Pay)
 */

import { buildQrSvg } from '@/lib/qrcode';

// Older settings schema/contracts seeded walletNumber/instapayAddress
// with these placeholder numbers when the tenant never set them; they name
// nobody the tenant configured, so they count as UNSET on every POS
// surface (receipt QR, kiosk QR) and must never print or be paid.
// Only the 523 placeholder counts as unset, in local, +20 and 0020
// forms; the 522 number is a genuine typed number and prints normally.
export const TRANSFER_PLACEHOLDER_NUMBERS = ['01018017523'];

export function isTransferPlaceholderNumber(value: unknown): boolean {
  const digits = String(value || '').replace(/[^0-9]/g, '');
  const local = digits.startsWith('0020')
    ? `0${digits.slice(4)}`
    : digits.startsWith('20') && digits.length === 12
      ? `0${digits.slice(2)}`
      : digits;
  return TRANSFER_PLACEHOLDER_NUMBERS.includes(local);
}

/** Genuine tenant transfer address/number, or '' when unset/placeholder. */
export function cleanTransferNumber(value: unknown): string {
  const text = String(value || '').trim();
  return text && !isTransferPlaceholderNumber(text) ? text : '';
}

export interface InstaPayQrParams {
  address: string;
  amount: number;
  currency?: string;
  invoiceRef?: string;
  size?: number;
  color?: string;
  bgColor?: string;
}

export interface InstaPayQrResult {
  payload: string;
  qrSvg: string;
  address: string;
  amount: number;
  currency: string;
  invoiceRef: string;
}

export interface WalletQrParams {
  walletNumber: string;
  providerName?: string;
  amount: number;
  currency?: string;
  invoiceRef?: string;
  size?: number;
  color?: string;
  bgColor?: string;
}

export interface WalletQrResult {
  payload: string;
  qrSvg: string;
  walletNumber: string;
  providerName: string;
  amount: number;
  currency: string;
  invoiceRef: string;
}

export interface PaymentLinkQrParams {
  baseUrl: string;
  amount: number;
  currency?: string;
  invoiceRef?: string;
  size?: number;
  color?: string;
  bgColor?: string;
}

export interface PaymentLinkQrResult {
  url: string;
  qrSvg: string;
  amount: number;
  currency: string;
  invoiceRef: string;
}

/**
 * Builds dynamic QR code for Egyptian InstaPay instant bank transfers.
 */
export function buildInstaPayQrPayload(params: InstaPayQrParams): InstaPayQrResult {
  const address = cleanTransferNumber(params.address);
  const amount = Number(params.amount || 0);
  const currency = params.currency || 'EGP';
  const invoiceRef = params.invoiceRef || `INV-${Date.now().toString().slice(-6)}`;
  const size = params.size || 140;
  // Unset/placeholder payee: no QR at all — a QR paying a seeded
  // placeholder number is worse than no QR option.
  if (!address) return { payload: '', qrSvg: '', address: '', amount, currency, invoiceRef };

  // Formatted InstaPay deep-link URI
  const formattedAmount = amount > 0 ? amount.toFixed(2) : '0.00';
  const payload = `instapay://pay?account=${encodeURIComponent(address)}&amount=${formattedAmount}&currency=${currency}&ref=${encodeURIComponent(invoiceRef)}`;

  const qrSvg = buildQrSvg(payload, {
    size,
    quietZone: 2,
    color: params.color || '#170e5e', // Royal Navy brand or #000 for print
    bgColor: params.bgColor || '#ffffff',
  });

  return {
    payload,
    qrSvg,
    address,
    amount,
    currency,
    invoiceRef,
  };
}

/**
 * Builds dynamic QR code for Egyptian Mobile Wallets (Vodafone Cash, Orange, Etisalat, WE, Meeza Digital).
 */
export function buildWalletQrPayload(params: WalletQrParams): WalletQrResult {
  const walletNumber = cleanTransferNumber(params.walletNumber);
  const providerName = String(params.providerName || '').trim() || 'محفظة إلكترونية';
  const amount = Number(params.amount || 0);
  const currency = params.currency || 'EGP';
  const invoiceRef = params.invoiceRef || `INV-${Date.now().toString().slice(-6)}`;
  const size = params.size || 140;
  if (!walletNumber) {
    return { payload: '', qrSvg: '', walletNumber: '', providerName, amount, currency, invoiceRef };
  }

  const formattedAmount = amount > 0 ? amount.toFixed(2) : '0.00';
  const payload = `TEL:${walletNumber}|AMT:${formattedAmount}|CUR:${currency}|REF:${encodeURIComponent(invoiceRef)}|PROVIDER:${encodeURIComponent(providerName)}`;

  const qrSvg = buildQrSvg(payload, {
    size,
    quietZone: 2,
    color: params.color || '#b91c1c', // High-contrast wallet red or #000 for print
    bgColor: params.bgColor || '#ffffff',
  });

  return {
    payload,
    qrSvg,
    walletNumber,
    providerName,
    amount,
    currency,
    invoiceRef,
  };
}

/**
 * Builds dynamic QR code for Card Payment Links & Apple Pay (Paymob / Geidea / Hosted Gateway).
 */
export function buildPaymentLinkQrPayload(params: PaymentLinkQrParams): PaymentLinkQrResult {
  const baseUrl = String(params.baseUrl || '').trim();
  const amount = Number(params.amount || 0);
  const currency = params.currency || 'EGP';
  const invoiceRef = params.invoiceRef || `INV-${Date.now().toString().slice(-6)}`;
  const size = params.size || 140;

  const separator = baseUrl.includes('?') ? '&' : '?';
  const url = baseUrl
    ? `${baseUrl}${separator}amount=${amount.toFixed(2)}&currency=${currency}&ref=${encodeURIComponent(invoiceRef)}`
    : `https://pay.zsystemai.com/checkout?ref=${encodeURIComponent(invoiceRef)}&amount=${amount.toFixed(2)}`;

  const qrSvg = buildQrSvg(url, {
    size,
    quietZone: 2,
    color: params.color || '#0f172a',
    bgColor: params.bgColor || '#ffffff',
  });

  return {
    url,
    qrSvg,
    amount,
    currency,
    invoiceRef,
  };
}
