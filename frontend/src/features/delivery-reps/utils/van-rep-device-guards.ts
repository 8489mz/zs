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
    if (!isWriteField(e.target)) return;
    const field = e.target as HTMLElement;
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
    field.blur();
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
 * One hardware-back step. Closes the topmost open dialog if any,
 * otherwise pops the tab history. Returns true when handled in-app.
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
 */
export function installVanRepSwipeBack(onBack: () => void, doc: Document = document): () => void {
  let startX = 0;
  let startY = 0;
  let tracking = false;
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
    if (e.touches.length !== 1 || isWriteField(e.target) || inHorizontalScroller(e.target)) {
      tracking = false;
      return;
    }
    tracking = true;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
  };
  const onTouchEnd = (e: TouchEvent) => {
    if (!tracking || e.changedTouches.length !== 1) return;
    tracking = false;
    const dx = e.changedTouches[0].clientX - startX;
    const dy = Math.abs(e.changedTouches[0].clientY - startY);
    if (dx >= 80 && dy <= 60) onBack();
  };
  doc.addEventListener('touchstart', onTouchStart, { passive: true });
  doc.addEventListener('touchend', onTouchEnd, { passive: true });
  return () => {
    doc.removeEventListener('touchstart', onTouchStart);
    doc.removeEventListener('touchend', onTouchEnd);
  };
}
