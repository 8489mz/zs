import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  installVanRepKeyboardGuard,
  installVanRepNoSelect,
  installVanRepSwipeBack,
  installVanRepOpenScrollGuard,
  handleVanRepBackStep,
  registerVanRepInternalBack,
  VAN_REP_NO_SELECT_CLASS,
} from './van-rep-device-guards';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildVanSettlementPrintLines, buildVanSettlementThermalReceiptHtml } from './van-settlement-receipt.utils';

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn());
  document.body.innerHTML = '';
});

function tap(el: HTMLElement) {
  el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
}

describe('van rep device guards (INV-VAN-REP-DEVICE-GUARDS)', () => {
  it('keyboard: single tap / autofocus blurred, double-tap keeps focus', () => {
    cleanups.push(installVanRepKeyboardGuard());
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    expect(document.activeElement).not.toBe(input);
    tap(input);
    input.focus();
    expect(document.activeElement).not.toBe(input);
    tap(input);
    tap(input);
    input.focus();
    expect(document.activeElement).toBe(input);
  });

  it('typed-qty input is exempt: one tap keeps focus (INV-VAN-QTY-FOCUS-NO-LOOP)', () => {
    // Live 2026-12-30 stack overflow: guard blurred the qty focus in
    // capture, the stepper onFocus then select()ed the blurred input,
    // select() refocused it, guard blurred again — synchronous loop.
    // Typed qty (2026-12-28) is explicitly one-tap, so qty inputs
    // opt out of the double-tap guard.
    cleanups.push(installVanRepKeyboardGuard());
    const input = document.createElement('input');
    input.dataset.vanQtyInput = 'true';
    input.value = '10';
    document.body.appendChild(input);
    input.focus();
    expect(document.activeElement).toBe(input);
  });

  it('non-exempt focus-select input cannot loop the guard (INV-VAN-GUARD-REENTRY-NO-LOOP)', () => {
    cleanups.push(installVanRepKeyboardGuard());
    const input = document.createElement('input');
    input.value = '10';
    document.body.appendChild(input);
    const blurSpy = vi.spyOn(input, 'blur');
    let depth = 0;
    // Worst future input: its onFocus select()s, select() refocuses
    // the blurred field, focusin re-enters the guard synchronously.
    // jsdom focus() inside a focus handler is a no-op, so re-dispatch
    // focusin to model the mobile-browser refocus chain.
    input.addEventListener('focusin', () => {
      input.select();
      if (depth < 20) {
        depth += 1;
        input.dispatchEvent(new Event('focusin', { bubbles: true }));
      }
    });
    expect(() => input.focus()).not.toThrow();
    expect(depth).toBe(20);
    // Guard blurs at most twice, then stops feeding the loop.
    expect(blurSpy.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('arming double-tap collapses selection, blocks selectstart, numeric pads pinned (INV-VAN-REP-NUMERIC-PAD-NO-SELECT-BAR)', () => {
    cleanups.push(installVanRepKeyboardGuard());
    const input = document.createElement('input');
    input.value = '100';
    document.body.appendChild(input);
    tap(input); tap(input);
    input.focus();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(3);
    expect(input.selectionEnd).toBe(3);
    const sel = new Event('selectstart', { bubbles: true, cancelable: true });
    input.dispatchEvent(sel);
    expect(sel.defaultPrevented).toBe(true);
    const collection = readFileSync(join(process.cwd(), 'src/features/delivery-reps/components/van-collection/collection-active-box.tsx'), 'utf8');
    expect(collection).toContain('<DecimalTextInput');
    const checkout = readFileSync(join(process.cwd(), 'src/features/delivery-reps/components/van-sale-checkout/VanCheckoutPaymentBody.tsx'), 'utf8');
    expect(checkout).toContain('<DecimalTextInput');
    const decimalInput = readFileSync(join(process.cwd(), 'src/shared/ui/decimal-input.tsx'), 'utf8');
    expect(decimalInput).toContain('inputMode={allowDecimal ? "decimal" : "numeric"}');
  });

  it('no-select class applied and removed, inputs exempt in CSS', () => {
    const off = installVanRepNoSelect();
    cleanups.push(off);
    expect(document.body.classList.contains(VAN_REP_NO_SELECT_CLASS)).toBe(true);
    const style = document.querySelector('style[data-van-rep-no-select]');
    expect(style?.textContent).toContain('-webkit-touch-callout: none');
    expect(style?.textContent).toContain('input');
    off();
    expect(document.body.classList.contains(VAN_REP_NO_SELECT_CLASS)).toBe(false);
  });

  it('back: closes top modal first, then previous tab, then unhandled', () => {
    document.body.innerHTML =
      '<div class="standard-dialog-container"><button class="standard-dialog-close-btn">x</button></div>';
    const close = vi.fn();
    document.querySelector('.standard-dialog-close-btn')!.addEventListener('click', close);
    const go = vi.fn();
    expect(handleVanRepBackStep(document, ['itinerary'], go)).toBe(true);
    expect(close).toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
    document.body.innerHTML = '';
    expect(handleVanRepBackStep(document, ['itinerary'], go)).toBe(true);
    expect(go).toHaveBeenCalledWith('itinerary');
    expect(handleVanRepBackStep(document, [], go)).toBe(false);
  });

  it('back: internal view closes before previous tab (INV-VAN-SWIPE-BACK-INTERNAL-VIEWS)', () => {
    const closeHub = vi.fn();
    const off = registerVanRepInternalBack(() => { closeHub(); return true; });
    cleanups.push(off);
    const go = vi.fn();
    expect(handleVanRepBackStep(document, ['itinerary'], go)).toBe(true);
    expect(closeHub).toHaveBeenCalledTimes(1);
    expect(go).not.toHaveBeenCalled();
    off();
    expect(handleVanRepBackStep(document, ['itinerary'], go)).toBe(true);
    expect(go).toHaveBeenCalledWith('itinerary');
  });

  it('swipe arrow never shows when no back step exists', async () => {
    const onBack = vi.fn();
    cleanups.push(installVanRepSwipeBack(onBack, document, () => false));
    const fire = (type: string, x: number, y: number) => {
      const ev = new Event(type, { bubbles: true }) as Event & { touches: any[]; changedTouches: any[] };
      ev.touches = [{ clientX: x, clientY: y }];
      ev.changedTouches = [{ clientX: x, clientY: y }];
      document.body.dispatchEvent(ev);
    };
    fire('touchstart', 20, 300);
    fire('touchmove', 120, 305);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(document.querySelector('.van-swipe-back-indicator')).toBeNull();
    fire('touchend', 160, 305);
    expect(onBack).not.toHaveBeenCalled();
  });

  it('swipe left-to-right = back; vertical/short swipes ignored', () => {
    const onBack = vi.fn();
    cleanups.push(installVanRepSwipeBack(onBack));
    const swipe = (x1: number, y1: number, x2: number, y2: number) => {
      const start = new Event('touchstart', { bubbles: true }) as Event & { touches: { clientX: number; clientY: number }[] };
      start.touches = [{ clientX: x1, clientY: y1 }];
      document.body.dispatchEvent(start);
      const end = new Event('touchend', { bubbles: true }) as Event & { changedTouches: { clientX: number; clientY: number }[] };
      end.changedTouches = [{ clientX: x2, clientY: y2 }];
      document.body.dispatchEvent(end);
    };
    swipe(20, 300, 160, 310);
    expect(onBack).toHaveBeenCalledTimes(1);
    swipe(20, 300, 60, 300);
    swipe(20, 100, 160, 320);
    swipe(300, 300, 100, 300);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('swipe back arrow follows the finger and vanishes on release (INV-VAN-SWIPE-BACK-INDICATOR)', async () => {
    const onBack = vi.fn();
    cleanups.push(installVanRepSwipeBack(onBack));
    const fire = (type: string, x: number, y: number) => {
      const ev = new Event(type, { bubbles: true }) as Event & {
        touches: { clientX: number; clientY: number }[];
        changedTouches: { clientX: number; clientY: number }[];
      };
      ev.touches = [{ clientX: x, clientY: y }];
      ev.changedTouches = [{ clientX: x, clientY: y }];
      document.body.dispatchEvent(ev);
    };
    fire('touchstart', 20, 300);
    fire('touchmove', 70, 305);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    const pill = document.querySelector('.van-swipe-back-indicator') as HTMLElement | null;
    expect(pill).not.toBeNull();
    expect(pill!.style.transform).toContain('translate3d');
    expect(Number(pill!.style.opacity)).toBeGreaterThan(0);
    fire('touchend', 70, 305);
    expect(document.querySelector('.van-swipe-back-indicator')).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('opened dialog starts at top; expansion below fold scrolls its start up (INV-VAN-OPEN-SCROLL-TOP)', async () => {
    cleanups.push(installVanRepOpenScrollGuard());
    const dialog = document.createElement('div');
    dialog.className = 'standard-dialog-container';
    dialog.innerHTML = '<div style="height:900px">محتوى</div>';
    const scrollSpy = vi.fn();
    dialog.scrollIntoView = scrollSpy;
    Object.defineProperty(dialog, 'getBoundingClientRect', {
      value: () => ({ top: 900, bottom: 1800, height: 900, left: 0, right: 300, width: 300 }),
    });
    document.body.appendChild(dialog);
    await new Promise((r) => setTimeout(r, 30));
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ block: 'start' }));

    const btn = document.createElement('button');
    btn.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-controls', 'exp-region');
    const region = document.createElement('div');
    region.id = 'exp-region';
    const regionScroll = vi.fn();
    region.scrollIntoView = regionScroll;
    Object.defineProperty(region, 'getBoundingClientRect', {
      value: () => ({ top: 950, bottom: 1400, height: 450, left: 0, right: 300, width: 300 }),
    });
    document.body.append(btn, region);
    btn.dispatchEvent(new Event('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));
    expect(regionScroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'start' }));
  });

  it('settlement doc never prints transfer numbers (internal doc)', () => {
    const receipt: any = {
      tripId: 19, receiptNo: 'SETTLE-TRIP-19', repName: 'محسن', cashierName: 'أمين الخزينة',
      salesAmount: 1870, cashSales: 1870, creditSales: 0, collectionsTotal: 0,
      returnsAmount: 0, cashRefunds: 0, creditReturns: 0, tripExpenses: 0,
      expectedCash: 1870, countedCash: 1800, variance: -70,
      stockVarianceAmount: 0, unloadedItemsCount: 0,
    };
    const settings: any = {
      storeName: 'عماد فخري', vanPrintShowTransferNumbers: true,
      walletNumber: '01018017522', walletProviderName: 'فودافون كاش', instapayAddress: '01018017522',
    };
    const lines = buildVanSettlementPrintLines(receipt, '80mm', { settings });
    const text = lines.map((l) => l.text).join('\n');
    expect(text).not.toContain('01018017522');
    expect(text).toContain('1800.00');
    expect(text).toContain('(مقيد على عهدة المندوب)');
    const html = buildVanSettlementThermalReceiptHtml(receipt, { settings });
    expect(html).not.toContain('01018017522');
  });
});
