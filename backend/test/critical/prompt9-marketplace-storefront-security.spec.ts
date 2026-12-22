/*
 * Prompt 9 [F1,F2,F3,SA13]: marketplace print XSS closed, storefront
 * fake coupon/cancel/edit success removed, table bill requires the
 * signed QR token.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  issueTableBillToken,
  verifyTableBillToken,
} from '../../src/modules/storefront/engines/table-bill-token.engine';
import { StorefrontTableBillService } from '../../src/modules/storefront/services/storefront-table-bill.service';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const fe = (rel: string) => read(`../../../frontend/src/${rel}`);

async function main(): Promise<void> {
  // F1: no raw document.write, escaped values, safe opener.
  for (const rel of [
    'features/settings/components/workspace-sections/marketplaces/marketplace-inbound-modals.tsx',
    'features/settings/components/workspace-sections/marketplaces/marketplace-onboarding.tsx',
  ]) {
    const src = fe(rel);
    assert.ok(!src.includes('document.write'), `${rel} has no document.write sink`);
    assert.ok(src.includes('openSafePrintDocument'), `${rel} uses safe print opener`);
    assert.ok(src.includes('escapeHtml('), `${rel} escapes interpolated values`);
  }

  // F2/F3: no fake discount, no fake success.
  const api = fe('features/storefront/api/storefront.api.ts');
  assert.ok(!api.includes('WELCOME10') && !api.includes('subtotal * 0.1'), 'no fake 10% coupon fallback');
  const cancel = api.slice(api.indexOf('cancelCustomerOrder'), api.indexOf('updateCustomerOrder'));
  assert.ok(!cancel.includes('catch'), 'cancel propagates real errors');
  const update = api.slice(api.indexOf('updateCustomerOrder'), api.indexOf('recordAbandonedCart'));
  assert.ok(!update.includes('catch') && !update.includes('totalAmount: 0'), 'edit propagates real errors');

  // SA13: token is bound to tenant+slug+table and fails closed.
  process.env.SESSION_CSRF_SECRET = 'prompt9-test-secret-0123456789';
  const token = issueTableBillToken('t1', 'shop', '5');
  assert.equal(verifyTableBillToken(token, 't1', 'shop', '5'), true);
  assert.equal(verifyTableBillToken(token, 't1', 'shop', '6'), false, 'other table rejected');
  assert.equal(verifyTableBillToken(token, 't2', 'shop', '5'), false, 'other tenant rejected');
  assert.equal(verifyTableBillToken(undefined, 't1', 'shop', '5'), false, 'missing token rejected');
  assert.equal(verifyTableBillToken('5', 't1', 'shop', '5'), false, 'bare table number rejected');

  const service = new StorefrontTableBillService({
    db: {} as never,
    getTenantBySlug: async () => ({ id: 't1' }) as never,
    getTenantSettingsMap: async () => new Map(),
  });
  await assert.rejects(() => service.getActiveTableBill('shop', '5'), /رابط الطاولة غير صالح/);
  await assert.rejects(() => service.getActiveTableBill('shop', '5', 'forged-token-value'), /رابط الطاولة غير صالح/);

  const qr = read('../../src/modules/storefront/services/storefront-settings.service.ts');
  assert.ok(qr.includes('issueTableBillToken'), 'printed QR carries the signed token');
  assert.ok(qr.includes('actorTenantId'), 'QR minting is bound to the caller tenant');

  // The token-carrying QR list must never be public: a slug guesser
  // fetching it would harvest every table token and defeat SA13.
  const pub = read('../../src/modules/storefront/storefront-public.controller.ts');
  assert.ok(!pub.includes("tables-qr')"), 'public controller exposes no tables-qr route');
  const merchant = read('../../src/modules/storefront/storefront-merchant.controller.ts');
  assert.ok(merchant.includes("@Get('tables-qr')"), 'tables-qr lives on the staff merchant controller');
  assert.ok(merchant.includes('SessionAuthGuard'), 'merchant controller is session guarded');

  const dialog = fe('shared/components/TableQrPrintDialog.tsx');
  assert.ok(dialog.includes('useTablesQrQuery'), 'print dialog fetches signed QR urls');
  assert.ok(dialog.includes('signedUrlByTable'), 'print dialog prints the signed url, not a local guess');
  console.log('prompt9-marketplace-storefront-security.spec: ok');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
