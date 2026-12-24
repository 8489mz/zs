import { describe, it, expect } from 'vitest';
import {
  buildInstaPayQrPayload,
  buildWalletQrPayload,
  buildPaymentLinkQrPayload,
} from './payment-qr';

describe('Payment QR Engine', () => {
  it('builds dynamic InstaPay QR payload and SVG', () => {
    const res = buildInstaPayQrPayload({
      address: '01001234567',
      amount: 250.75,
      currency: 'EGP',
      invoiceRef: 'INV-001',
    });

    expect(res.address).toBe('01001234567');
    expect(res.amount).toBe(250.75);
    expect(res.payload).toBe('instapay://pay?account=01001234567&amount=250.75&currency=EGP&ref=INV-001');
    expect(res.qrSvg).toContain('<svg');
    expect(res.qrSvg).toContain('</svg>');
  });

  it('builds dynamic Mobile Wallet QR payload and SVG', () => {
    const res = buildWalletQrPayload({
      walletNumber: '01001234567',
      providerName: 'فودافون كاش',
      amount: 500,
      currency: 'EGP',
      invoiceRef: 'INV-002',
    });

    expect(res.walletNumber).toBe('01001234567');
    expect(res.providerName).toBe('فودافون كاش');
    expect(res.payload).toContain('TEL:01001234567');
    expect(res.payload).toContain('AMT:500.00');
    expect(res.payload).toContain('PROVIDER:%D9%81%D9%88%D8%AF%D8%A7%D9%81%D9%88%D9%86%20%D9%83%D8%A7%D8%B4');
    expect(res.qrSvg).toContain('<svg');
  });

  it('builds dynamic Payment Link QR payload with custom base URL', () => {
    const res = buildPaymentLinkQrPayload({
      baseUrl: 'https://pay.example.com/checkout',
      amount: 100,
      currency: 'EGP',
      invoiceRef: 'INV-003',
    });

    expect(res.amount).toBe(100);
    expect(res.url).toBe('https://pay.example.com/checkout?amount=100.00&currency=EGP&ref=INV-003');
    expect(res.qrSvg).toContain('<svg');
  });

  it('never injects the seeded placeholder when address or walletNumber is unset', () => {
    for (const unset of ['', '01018017523', '+201018017523', '00201018017523']) {
      const resInsta = buildInstaPayQrPayload({ address: unset, amount: 50 });
      expect(resInsta.address).toBe('');
      expect(resInsta.payload).toBe('');
      expect(resInsta.qrSvg).toBe('');

      const resWallet = buildWalletQrPayload({ walletNumber: unset, amount: 50 });
      expect(resWallet.walletNumber).toBe('');
      expect(resWallet.payload).toBe('');
      expect(resWallet.qrSvg).toBe('');
    }
  });

  it('keeps a genuine tenant number unchanged, including +20 form', () => {
    const res = buildWalletQrPayload({ walletNumber: '+201001234567', amount: 50 });
    expect(res.walletNumber).toBe('+201001234567');
    expect(res.payload).toContain('TEL:+201001234567');
    const own = buildWalletQrPayload({ walletNumber: '01018017522', amount: 50 });
    expect(own.walletNumber).toBe('01018017522');
    expect(own.payload).toContain('TEL:01018017522');
    const insta = buildInstaPayQrPayload({ address: 'merchant@instapay', amount: 50 });
    expect(insta.address).toBe('merchant@instapay');
    expect(insta.qrSvg).toContain('<svg');
  });
});
