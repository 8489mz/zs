import React from 'react';

/**
 * Owner device rules (2026-12-24, Sunmi handheld photos):
 * - No automatic keyboard on rep screens: a search/write field only
 *   takes focus (and raises the keyboard) after a double-tap on it.
 *   Single taps and programmatic focus()/autoFocus are blurred away.
 * - No COPY/SHARE/SELECT ALL bar: text selection + iOS callout are
 *   disabled on rep screens except inside input/textarea fields.
 * - Android hardware back stays inside the app: close the top modal
 *   first, then walk back through visited tabs; at the root tab it
 *   reports unhandled so the shell can minimize instead of exiting.
 */

const DOUBLE_TAP_MS = 450;

function isWriteField(el: EventTarget | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName !== 'INPUT') return false;
  const type = (el as HTMLInputElement).type || 'text';
  return ['text', 'search', 'tel', 'number', 'email', 'password', 'url', ''].includes(type);
}

/** Install the double-tap keyboard guard. Returns a cleanup function. */
export function installVanRepKeyboardGuard(doc: Document = document): () => void {
  let lastTapAt = 0;
  let lastTapField: HTMLElement | null = null;
  let armedField: HTMLElement | null = null;
  let armedUntil = 0;
  let blurring = false;
  let blurStreakField: HTMLElement | null = null;
  let blurStreak = 0;
  let blurStreakAt = 0;

  const onPointerDown = (e: Event) => {
    const field = isWriteField(e.target) ? (e.target as HTMLElement) : null;
    if (!field) return;
    const now = Date.now();
    if (field === lastTapField && now - lastTapAt <= DOUBLE_TAP_MS) {
      armedField = field;
      armedUntil = now + DOUBLE_TAP_MS;
      lastTapField = null;
      lastTapAt = 0;
    } else {
      lastTapField = field;
      lastTapAt = now;
    }
  };

  const onFocusIn = (e: Event) => {
    // INV-VAN-GUARD-REENTRY-NO-LOOP: a focus handler that select()s /
    // refocuses its own field re-enters this guard synchronously in
    // the same stack as our blur(). The re-entrancy flag + streak
    // cap below stop feeding that loop — the exotic field simply
    // keeps focus once instead of looping until Maximum call stack.
    // Qty exemption below stays the primary fix.
    if (!isWriteField(e.target)) return;
    // Two guard blurs of the same field inside 100ms is already a
    // refocus loop (a human double-tap arms instead); stop blurring
    // so the stack unwinds. Separate user taps are separate tasks
    // and never reach the streak cap.
    if (blurring && e.target === blurStreakField && blurStreak >= 2 && Date.now() - blurStreakAt <= 100) {
      return;
    }
    const field = e.target as HTMLElement;
    // INV-VAN-QTY-FOCUS-NO-LOOP (2026-12-30 live stack overflow):
    // typed-qty inputs are explicitly one-tap (INV-VAN-TYPED-QTY).
    // Blurring them here while their onFocus select()s the value
    // refocuses the input (select() focuses on mobile browsers),
    // which re-enters this guard synchronously until the stack
    // blows. Qty steppers opt out via data-van-qty-input.
    if (field.dataset.vanQtyInput === 'true') return;
    if (field === armedField && Date.now() <= armedUntil) {
      // The double-tap that arms the keyboard must not word-select the
      // value (iOS Cut/Copy bar over the form): collapse to the end.
      const input = field as HTMLInputElement;
      try {
        const end = input.value?.length ?? 0;
        input.setSelectionRange?.(end, end);
      } catch { /* number/date inputs reject selection ranges */ }
      return;
    }
    // Single tap / autofocus / programmatic focus: no keyboard.
    blurring = true;
    if (field === blurStreakField && Date.now() - blurStreakAt <= 100) blurStreak += 1;
    else {
      blurStreakField = field;
      blurStreak = 1;
    }
    blurStreakAt = Date.now();
    try {
      field.blur();
    } finally {
      queueMicrotask(() => {
        blurring = false;
      });
    }
  };

  const onSelectStart = (e: Event) => {
    // Only the arming double-tap window: block the native word
    // selection it triggers; deliberate selection later still works.
    if (isWriteField(e.target) && e.target === armedField && Date.now() <= armedUntil) {
      e.preventDefault();
    }
  };

  doc.addEventListener('pointerdown', onPointerDown, true);
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('selectstart', onSelectStart, true);
  return () => {
    doc.removeEventListener('pointerdown', onPointerDown, true);
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('selectstart', onSelectStart, true);
  };
}

export const VAN_REP_NO_SELECT_CLASS = 'van-rep-no-select';

export const VAN_REP_NO_SELECT_CSS = `
  body.${VAN_REP_NO_SELECT_CLASS}, body.${VAN_REP_NO_SELECT_CLASS} * {
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
  }
  body.${VAN_REP_NO_SELECT_CLASS} input,
  body.${VAN_REP_NO_SELECT_CLASS} textarea,
  body.${VAN_REP_NO_SELECT_CLASS} [contenteditable="true"] {
    -webkit-user-select: text;
    user-select: text;
    -webkit-touch-callout: none;
  }
`;

/** Disable text selection/callout while mounted. Returns cleanup. */
export function installVanRepNoSelect(doc: Document = document): () => void {
  const style = doc.createElement('style');
  style.dataset.vanRepNoSelect = '1';
  style.textContent = VAN_REP_NO_SELECT_CSS;
  doc.head.appendChild(style);
  doc.body.classList.add(VAN_REP_NO_SELECT_CLASS);
  return () => {
    doc.body.classList.remove(VAN_REP_NO_SELECT_CLASS);
    style.remove();
  };
}

/**
 * INV-VAN-SWIPE-BACK-INTERNAL-VIEWS: internal views (customer hub,
 * return sub-mode, pre-sales/load company drill-down, selected-items
 * tab) register a back handler while open. One back step walks:
 * top dialog -> newest internal view -> previous tab. Before this,
 * swipe showed its arrow on those pages but only popped tab history,
 * so inside a hub/company it navigated nowhere (or left the tab).
 */
const internalBackHandlers: Array<() => boolean> = [];

export function registerVanRepInternalBack(handler: () => boolean): () => void {
  internalBackHandlers.push(handler);
  return () => {
    const i = internalBackHandlers.lastIndexOf(handler);
    if (i >= 0) internalBackHandlers.splice(i, 1);
  };
}

export function hasVanRepInternalBack(): boolean {
  return internalBackHandlers.length > 0;
}

/** React hook: while `active`, back closes this internal view. */
export function useVanRepInternalBack(active: boolean, onBack: () => void): void {
  const ref = React.useRef(onBack);
  ref.current = onBack;
  React.useEffect(() => {
    if (!active) return;
    return registerVanRepInternalBack(() => {
      ref.current();
      return true;
    });
  }, [active]);
}

/**
 * One hardware-back step. Closes the topmost open dialog if any,
 * then the newest internal view, otherwise pops the tab history.
 * Returns true when handled in-app.
 */
export function handleVanRepBackStep<T extends string>(
  doc: Document,
  tabHistory: T[],
  goToTab: (tab: T) => void,
): boolean {
  const dialogs = doc.querySelectorAll('.standard-dialog-container, [role="dialog"]');
  const top = dialogs[dialogs.length - 1] as HTMLElement | undefined;
  if (top) {
    const closeBtn = top.querySelector(
      '.standard-dialog-close-btn, [data-dialog-close], button[aria-label="close"], button[aria-label="إغلاق"]',
    ) as HTMLElement | null;
    if (closeBtn) {
      closeBtn.click();
      return true;
    }
  }
  for (let i = internalBackHandlers.length - 1; i >= 0; i--) {
    if (internalBackHandlers[i]()) return true;
  }
  const prev = tabHistory.pop();
  if (prev) {
    goToTab(prev);
    return true;
  }
  return false;
}

/**
 * Swipe left-to-right anywhere = back (owner). Ignores swipes that
 * start inside a horizontally scrollable strip or a write field so
 * scrollers/buttons/typing keep working.
 *
 * While the finger moves, a light back-arrow pill follows it from
 * the left edge (CSS transform/opacity only, rAF-throttled, no
 * library): it grows with the drag and turns solid once the 80px
 * back threshold is crossed, so the rep sees the gesture register
 * before lifting the finger. Removed on touchend/touchcancel.
 */
export const VAN_SWIPE_BACK_INDICATOR_CLASS = 'van-swipe-back-indicator';

export function installVanRepSwipeBack(onBack: () => void, doc: Document = document, canBack?: () => boolean): () => void {
  let startX = 0;
  let startY = 0;
  let tracking = false;
  let indicator: HTMLElement | null = null;
  let rafPending = false;
  let rafId: number | null = null;
  let lastDx = 0;
  let lastDy = 0;

  const ensureIndicator = (): HTMLElement => {
    if (!indicator) {
      indicator = doc.createElement('div');
      indicator.className = VAN_SWIPE_BACK_INDICATOR_CLASS;
      indicator.setAttribute('aria-hidden', 'true');
      indicator.textContent = '\u2190';
      indicator.style.cssText = [
        'position:fixed',
        'left:0',
        'top:50%',
        'z-index:2147483000',
        'width:44px',
        'height:44px',
        'border-radius:50%',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'font-size:22px',
        'font-weight:800',
        'color:#ffffff',
        'background:rgba(23,14,94,0.55)',
        'box-shadow:0 4px 14px rgba(15,23,42,0.35)',
        'pointer-events:none',
        'opacity:0',
        'will-change:transform,opacity',
      ].join(';');
      doc.body.appendChild(indicator);
    }
    return indicator;
  };

  const paintIndicator = () => {
    rafPending = false;
    if (!tracking) return;
    const el = ensureIndicator();
    const dx = Math.max(0, lastDx);
    const progress = Math.min(1, dx / 80);
    const follow = Math.min(dx * 0.6, 72);
    el.style.transform = `translate3d(${follow - 48}px,-50%,0) scale(${0.7 + progress * 0.3})`;
    el.style.opacity = String(Math.min(1, progress * 1.4));
    el.style.background = progress >= 1 ? 'rgba(23,14,94,0.95)' : 'rgba(23,14,94,0.55)';
  };

  const hideIndicator = () => {
    if (rafId != null) {
      doc.defaultView?.cancelAnimationFrame?.(rafId);
      rafId = null;
    }
    rafPending = false;
    indicator?.remove();
    indicator = null;
  };

  const inHorizontalScroller = (el: EventTarget | null): boolean => {
    let node = el instanceof HTMLElement ? el : null;
    while (node && node !== doc.body) {
      if (node.scrollWidth > node.clientWidth + 4) {
        const overflowX = getComputedStyle(node).overflowX;
        if (overflowX === 'auto' || overflowX === 'scroll') return true;
      }
      node = node.parentElement;
    }
    return false;
  };
  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1 || isWriteField(e.target) || inHorizontalScroller(e.target) || (canBack && !canBack())) {
      tracking = false;
      hideIndicator();
      return;
    }
    tracking = true;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    lastDx = 0;
    lastDy = 0;
  };
  const onTouchMove = (e: TouchEvent) => {
    if (!tracking || e.touches.length !== 1) {
      hideIndicator();
      return;
    }
    lastDx = e.touches[0].clientX - startX;
    lastDy = Math.abs(e.touches[0].clientY - startY);
    if (lastDx <= 8 || lastDy > 60) {
      hideIndicator();
      return;
    }
    if (!rafPending) {
      rafPending = true;
      const raf = doc.defaultView?.requestAnimationFrame;
      if (raf)
        rafId = raf(() => {
          rafId = null;
          paintIndicator();
        });
      else paintIndicator();
    }
  };
  const onTouchEnd = (e: TouchEvent) => {
    const wasTracking = tracking;
    tracking = false;
    hideIndicator();
    if (!wasTracking || e.changedTouches.length !== 1) return;
const dx = e.changedTouches[0].clientX - startX;
    const dy = Math.abs(e.changedTouches[0].clientY - startY);
    if (dx >= 80 && dy <= 60) onBack();
  };
  const onTouchCancel = () => {
    tracking = false;
    hideIndicator();
  };
  doc.addEventListener('touchstart', onTouchStart, { passive: true });
  doc.addEventListener('touchmove', onTouchMove, { passive: true });
  doc.addEventListener('touchend', onTouchEnd, { passive: true });
  doc.addEventListener('touchcancel', onTouchCancel, { passive: true });
  const onVisibility = () => {
    if (doc.visibilityState === 'hidden') {
      tracking = false;
      hideIndicator();
    }
  };
  const onBlur = () => {
    tracking = false;
    hideIndicator();
  };
  doc.addEventListener('visibilitychange', onVisibility);
  doc.defaultView?.addEventListener('blur', onBlur);
return () => {
    doc.removeEventListener('touchstart', onTouchStart);
    doc.removeEventListener('touchmove', onTouchMove);
    doc.removeEventListener('touchend', onTouchEnd);
    doc.removeEventListener('touchcancel', onTouchCancel);
    doc.removeEventListener('visibilitychange', onVisibility);
    doc.defaultView?.removeEventListener('blur', onBlur);
hideIndicator();
  };
}

/**
 * Anything the rep opens starts at its beginning (owner): a dialog
 * or popup opens scrolled to its top, and an inline expansion /
 * section opened by a button below the fold auto-scrolls so its
 * start sits at the top of the screen — no manual scrolling to find
 * where it begins. Android APK and Bluefy alike (plain DOM).
 *
 * Dialogs: a MutationObserver spots a newly added dialog, resets
 * every scrollable inside it to the top, and brings its start into
 * view. Expansions: a click on a button that flips aria-expanded to
 * true (or carries data-van-scroll-open) scrolls the controlled
 * region — aria-controls target, else the next sibling — to the top
 * when it opens below the fold.
 */
export function installVanRepOpenScrollGuard(doc: Document = document): () => void {
  const view = doc.defaultView;
  const scrollStartIntoView = (el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    const viewportH = view?.innerHeight || 0;
    if (viewportH > 0 && rect.top >= 0 && rect.top < viewportH * 0.5) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const resetDialogScroll = (root: HTMLElement) => {
    root.scrollTop = 0;
    root.querySelectorAll<HTMLElement>('*').forEach((node) => {
      if (node.scrollHeight > node.clientHeight) node.scrollTop = 0;
    });
    scrollStartIntoView(root);
  };

  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver((mutations) => {
          for (const mutation of mutations) {
            mutation.addedNodes.forEach((node) => {
              if (!(node instanceof HTMLElement)) return;
              const dialog = node.matches('.standard-dialog-container, [role="dialog"]')
                ? node
                : node.querySelector<HTMLElement>('.standard-dialog-container, [role="dialog"]');
              if (dialog) resetDialogScroll(dialog);
            });
          }
        })
      : null;
  observer?.observe(doc.body, { childList: true, subtree: true });

  const onClick = (e: Event) => {
    const target = e.target instanceof HTMLElement ? e.target.closest('button, [role="button"]') : null;
    if (!(target instanceof HTMLElement)) return;
    const wantsScroll = target.hasAttribute('data-van-scroll-open') || target.hasAttribute('aria-expanded');
    if (!wantsScroll) return;
    // Let React render the expansion first, then bring its start up.
    setTimeout(() => {
      if (target.getAttribute('aria-expanded') === 'false') return;
      const controlsId = target.getAttribute('aria-controls');
      const region =
        (controlsId ? doc.getElementById(controlsId) : null) ||
        (target.nextElementSibling instanceof HTMLElement ? target.nextElementSibling : null);
      if (region) scrollStartIntoView(region);
    }, 60);
  };
  doc.addEventListener('click', onClick, true);

  return () => {
    observer?.disconnect();
    doc.removeEventListener('click', onClick, true);
  };
}
