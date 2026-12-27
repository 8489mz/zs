/* One posted sale gives exactly one kitchen ticket, whatever the two switches
 * say, offline included; and a ticket the server may already have printed is
 * never printed again from this device. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPosWorkspaceAsyncActions } from '@/features/pos/hooks/pos-workspace-actions/createPosWorkspaceAsyncActions';
import { kitchenPrintersApi } from '@/features/pos/api/kitchen-printers.api';
import { printHtmlDocument } from '@/lib/browser';
import { legacyKitchenAutoPrint } from '@/lib/pos-printing/kitchen-auto-print-owner';
import { printKitchenTicketAuto } from '@/lib/pos-printing/kitchen';

vi.mock('@/lib/browser', () => ({
  escapeHtml: (value: string) => value,
  getCachedAppSettings: () => ({}),
  printHtmlDocument: vi.fn(),
}));
vi.mock('@/features/pos/api/kitchen-printers.api', () => ({ kitchenPrintersApi: { printTicket: vi.fn() } }));
vi.mock('@/app/providers', () => ({ queryClient: { invalidateQueries: vi.fn() } }));
vi.mock('@/features/storefront/api/storefront.api', () => ({ storefrontApi: { updateOrderStatus: vi.fn() } }));
vi.mock('@/lib/pos-printing', () => ({ printPostedSaleReceipt: vi.fn() }));
vi.mock('@/features/pos/lib/pos-offline-sync', () => ({ getPosTerminalCode: () => 'T1' }));

const printTicket = vi.mocked(kitchenPrintersApi.printTicket);
const localTickets = () =>
  vi.mocked(printHtmlDocument).mock.calls.filter(([title]) => String(title).startsWith('المطبخ')).length;

const sent = [{ printerId: 1, printerName: 'hot', station: 'kitchen', ok: true }];

async function sellOnce(settings: Record<string, unknown>, createdSale: Record<string, unknown>) {
  const line = { lineKey: 'k', productId: '1', name: 'Burger', price: 99, qty: 1, unitMultiplier: 1 };
  const setPostSaleSaleKey = vi.fn();
  const known: Record<string, unknown> = {
    cart: [line],
    settings,
    totals: { total: 99, subTotal: 99, discountValue: 0, deliveryFee: 0, serviceCharge: 0, taxRate: 0 },
    cashAmount: 99,
    cardAmount: 0,
    transferAmount: 0,
    paidAmount: 99,
    discount: 0,
    paymentType: 'cash',
    paymentChannel: 'cash',
    orderType: 'takeaway',
    hasOperationalSetup: true,
    hasCatalogReady: true,
    canSubmitSale: true,
    requiresCashierShift: false,
    setPostSaleSaleKey,
    createSale: { mutateAsync: vi.fn().mockResolvedValue(createdSale), isPending: false },
  };
  // Every other setter is a no-op and every other value is empty.
  const params = new Proxy(known, {
    get: (target, key: string) => (key in target ? target[key] : /^(set|request)/.test(key) ? () => {} : undefined),
  });
  const actions = createPosWorkspaceAsyncActions(params as never, { resetPosDraft: vi.fn() } as never);
  await expect(actions.handleSubmit({})).resolves.toBe(true);
  // PosWorkspace prints after posting only while the success dialog is held open.
  const dialogKept = Boolean(setPostSaleSaleKey.mock.calls[setPostSaleSaleKey.mock.calls.length - 1]?.[0]);
  return dialogKept && legacyKitchenAutoPrint(settings) ? 1 : 0;
}

describe('one posted sale, one kitchen ticket', () => {
  beforeEach(() => {
    vi.mocked(printHtmlDocument).mockClear();
    printTicket.mockReset();
  });

  const bools = [false, true];
  const table = bools.flatMap((enabled) =>
    bools.flatMap((auto) =>
      bools.flatMap((onPost) => bools.map((autoReceipt) => ({ enabled, auto, onPost, autoReceipt }))),
    ),
  );

  for (const row of table) {
    for (const offline of bools) {
      it(`enabled=${row.enabled} auto=${row.auto} onPost=${row.onPost} receipt=${row.autoReceipt} offline=${offline}`, async () => {
        printTicket.mockResolvedValue({ results: sent });
        const settings = {
          restaurantModuleEnabled: true,
          posKitchenPrinterEnabled: row.enabled,
          posKitchenPrinterAuto: row.auto,
          posAutoPrintKitchenReceipt: row.onPost,
          posAutoPrintReceipt: row.autoReceipt,
        };
        const sale = offline
          ? { id: '7b1c9a52-0d7e-4c3f-9d58-2f0a6c1e9b44', docNo: 'OFF-1', offline: true }
          : { id: 7, docNo: 'S-7' };
        const fromDialog = await sellOnce(settings, sale);
        const total = localTickets() + printTicket.mock.calls.length + fromDialog;
        expect(total).toBe(row.onPost || (row.enabled && row.auto) ? 1 : 0);
        if (offline) expect(printTicket).not.toHaveBeenCalled();
      });
    }
  }
});

describe('kitchen ticket fallback', () => {
  const sale = { id: '7', docNo: 'S-7', items: [] };
  beforeEach(() => {
    vi.mocked(printHtmlDocument).mockClear();
    printTicket.mockReset();
  });

  it.each([
    ['a refusal by the server', { status: 403 }],
    ['the deploy maintenance page', { status: 503, code: 'maintenance' }],
  ])('prints locally after %s', async (_name, error) => {
    printTicket.mockRejectedValue(error);
    await expect(printKitchenTicketAuto(sale, {})).resolves.toMatchObject({ mode: 'electron-fallback' });
    expect(localTickets()).toBe(1);
  });

  it('prints locally when the browser is offline', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    printTicket.mockRejectedValue({ status: 0, code: 'network_error' });
    await printKitchenTicketAuto(sale, {});
    expect(localTickets()).toBe(1);
    online.mockRestore();
  });

  it.each([
    ['a client timeout', { status: 408, code: 'timeout' }],
    ['a dropped connection while online', { status: 0, code: 'network_error' }],
    ['a server error', { status: 500 }],
    ['a gateway timeout', { status: 504 }],
  ])('only warns after %s', async (_name, error) => {
    printTicket.mockRejectedValue(error);
    await expect(printKitchenTicketAuto(sale, {})).resolves.toMatchObject({ mode: 'unknown' });
    expect(localTickets()).toBe(0);
  });
});
