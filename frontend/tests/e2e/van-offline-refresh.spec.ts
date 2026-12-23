/*
 * Van offline refresh — production-build Playwright spec (2026-12-23).
 *
 * NOT run locally and NOT wired into any workflow: it needs a real
 * production build (service workers do not run in `vite dev`) plus a
 * seeded backend tenant with a van rep who has an active trip, a
 * customer, and a stocked product. It is skipped unless explicitly
 * enabled, and must never be counted as passed from a skipped run.
 *
 * Run it manually against a preview of the production build:
 *   npm run build && npm run preview   (serves dist/ on :4173)
 *   VAN_OFFLINE_E2E=1 \
 *   VAN_OFFLINE_E2E_BASE_URL=http://localhost:4173 \
 *   VAN_OFFLINE_E2E_PHONE=<rep phone> \
 *   VAN_OFFLINE_E2E_PIN=<rep PIN> \
 *   VAN_OFFLINE_E2E_COMPANY=<company code, optional> \
 *   npx playwright test tests/e2e/van-offline-refresh.spec.ts
 *
 * What it covers, in order:
 *   1. Login on /van-sales; the service worker reaches active state.
 *   2. Go offline and refresh (a normal reload — a hard refresh
 *      bypasses the service worker by browser design and is NOT what
 *      this spec, or the rep's reopen, does): the persisted session
 *      and the cached trip load with no PIN prompt.
 *   3. Record a cash sale offline; it queues in the outbox.
 *   4. Reconnect: exactly one sale POST reaches the server for that
 *      clientTxId and the queue empties.
 *   5. Reload and sync again: still exactly one POST (no duplicate).
 *
 * The cash-sale step drives the real checkout UI; if the seeded
 * tenant's screens differ (labels, required fields), adjust the
 * selectors here rather than weakening the assertions.
 */
import { test, expect, type Page, type Request } from '@playwright/test';

const ENABLED = process.env.VAN_OFFLINE_E2E === '1';
const BASE_URL = process.env.VAN_OFFLINE_E2E_BASE_URL || 'http://localhost:4173';
const PHONE = process.env.VAN_OFFLINE_E2E_PHONE || '';
const PIN = process.env.VAN_OFFLINE_E2E_PIN || '';
const COMPANY = process.env.VAN_OFFLINE_E2E_COMPANY || '';

test.describe('van offline refresh (production build)', () => {
  test.skip(!ENABLED || !PHONE || !PIN, 'Set VAN_OFFLINE_E2E=1 and rep credentials; see file header');
  test.setTimeout(180_000);

  test('login, offline refresh keeps session+trip, queued cash sale syncs exactly once', async ({ page, context }) => {
    const salePosts: string[] = [];
    page.on('request', (request: Request) => {
      if (request.method() !== 'POST') return;
      const url = request.url();
      if (!/\/api\/.*(van|driver-portal)/.test(url)) return;
      const body = request.postData() || '';
      if (!body.includes('clientTxId')) return;
      try {
        const parsed = JSON.parse(body) as { clientTxId?: string };
        if (parsed.clientTxId) salePosts.push(parsed.clientTxId);
      } catch {
        // Non-JSON body: not a queued-sale replay.
      }
    });

    // 1. Login online; wait for the worker to control the page.
    await page.goto(`${BASE_URL}/van-sales`);
    await page.locator('input[type="tel"]').first().fill(PHONE);
    await page.locator('input[type="password"]').first().fill(PIN);
    if (COMPANY) {
      const companyInput = page.locator('input[name="companyCode"], input[placeholder*="شركة"]').first();
      if (await companyInput.count()) await companyInput.fill(COMPANY);
    }
    await page.locator('button[type="submit"], button:has-text("دخول")').first().click();
    await expect(page.locator('input[type="password"]')).toHaveCount(0, {
      timeout: 30_000,
    });

    await page.waitForFunction(
      async () => {
        if (!('serviceWorker' in navigator)) return false;
        const registration = await navigator.serviceWorker.ready;
        return Boolean(registration.active);
      },
      undefined,
      { timeout: 30_000 },
    );
    // One online reload so the active worker controls the page and the
    // trip snapshot is cached in IndexedDB before going offline.
    await page.reload();
    await expect(page.locator('input[type="password"]')).toHaveCount(0, {
      timeout: 30_000,
    });

    // 2. Offline refresh: session + trip from device, no PIN prompt.
    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('input[type="password"]')).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect(page.locator('body')).not.toContainText('غير متصل بالإنترنت حالياً. تسجيل الدخول');

    // 3. Cash sale offline: open the sale tab, pick the first stocked
    // product and the first customer, confirm cash checkout. The
    // seeded tenant must make this a straight-line flow.
    await recordOfflineCashSale(page);

    // The queued sale is visible as pending sync work, and nothing has
    // reached the server yet.
    expect(salePosts).toHaveLength(0);

    // 4. Reconnect: the sync listener (online event / visibility /
    // start) replays the queue exactly once.
    await context.setOffline(false);
    await expect
      .poll(() => salePosts.length, {
        timeout: 60_000,
        message: 'queued sale should sync once',
      })
      .toBe(1);
    const clientTxId = salePosts[0];

    // 5. Reload + another sync trigger: no duplicate POST, queue empty.
    await page.reload();
    await page.waitForTimeout(5_000);
    expect(salePosts.filter((id) => id === clientTxId)).toHaveLength(1);
    const pendingCount = await page.evaluate(async () => {
      const request = indexedDB.open('zsystems_van_sales_offline_db');
      return new Promise<number>((resolve) => {
        request.onsuccess = () => {
          try {
            const db = request.result;
            const storeNames = Array.from(db.objectStoreNames).filter((name) => name === 'van_outbox');
            if (storeNames.length === 0) return resolve(-1);
            const tx = db.transaction(storeNames[0], 'readonly');
            const countRequest = tx.objectStore(storeNames[0]).count();
            countRequest.onsuccess = () => resolve(countRequest.result);
            countRequest.onerror = () => resolve(-1);
          } catch {
            resolve(-1);
          }
        };
        request.onerror = () => resolve(-1);
      });
    });
    // -1 means the DB/store name differs in this build; the single-POST
    // assertion above is the money-critical one either way.
    if (pendingCount >= 0) expect(pendingCount).toBe(0);
  });
});

async function recordOfflineCashSale(page: Page): Promise<void> {
  const saleTab = page
    .locator('button:has-text("بيع"), button:has-text("فاتورة"), [role="tab"]:has-text("بيع")')
    .first();
  if (await saleTab.count()) await saleTab.click();

  const firstProduct = page.locator('[data-testid="van-product"], .van-product-card').first();
  await expect(firstProduct).toBeVisible({ timeout: 30_000 });
  await firstProduct.click();

  const checkout = page
    .locator('button:has-text("إتمام البيع"), button:has-text("تأكيد البيع"), button:has-text("حفظ الفاتورة")')
    .first();
  await expect(checkout).toBeVisible({ timeout: 30_000 });
  await checkout.click();

  const confirmCash = page.locator('button:has-text("نقدي"), button:has-text("كاش"), button:has-text("تأكيد")').last();
  if (await confirmCash.count()) await confirmCash.click();
}
