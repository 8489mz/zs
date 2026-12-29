import React from 'react';
import ReactDOM from 'react-dom/client';
import { AppProviders } from '@/app/providers';
import { AppRouter } from '@/app/router';
import '@/styles/app.css';
import '@/lib/i18n';
import { initErrorTracking } from '@/lib/error-tracking';

// Sentry is loaded on demand (and only when enabled) — see src/lib/error-tracking.ts (PERF-7).
initErrorTracking();

import { reportFrontendError } from '@/lib/frontend-error-report';
import { recordRouteBreadcrumb } from '@/lib/error-breadcrumbs';
import { isElectronOrSelfContainedDesktop } from '@/lib/runtime-environment';
import { readBuildId } from '@/lib/build-id';

const reportGlobalError = (error: any, type: string) => {
  const apiStatus =
    typeof error?.status === 'number' && Number.isFinite(error.status)
      ? error.status
      : typeof error?.response?.status === 'number' && Number.isFinite(error.response.status)
        ? error.response.status
        : undefined;
  const apiCode =
    typeof error?.code === 'string'
      ? error.code
      : typeof error?.response?.data?.code === 'string'
        ? error.response.data.code
        : undefined;

  reportFrontendError({
    message: error?.message || String(error),
    stack: error?.stack,
    type,
    apiStatus,
    apiCode,
  });
};

window.addEventListener('error', (event) => {
  reportGlobalError(event.error || { message: event.message }, 'window.error');
});

window.addEventListener('unhandledrejection', (event) => {
  reportGlobalError(event.reason || { message: 'Unhandled Rejection' }, 'unhandledrejection');
});

if (typeof window !== 'undefined') {
  recordRouteBreadcrumb(window.location.href);
  window.addEventListener('popstate', () => recordRouteBreadcrumb(window.location.href));
  window.addEventListener('hashchange', () => recordRouteBreadcrumb(window.location.href));
}

import { ActivationGuard } from '@/shared/components/ActivationGuard';
import { SilentErrorBoundary } from '@/core/components/SilentErrorBoundary';
import { PwaUpdateBanner } from '@/app/pwa-update-banner';
import { initProductIconTheme } from '@/shared/components/icons/product-icon-theme';
import { initDisplaySurfaceThemeEarly } from '@/lib/theme';
import { initSeasonalThemeEarly } from '@/lib/seasonal-theme';
import { initUniversalHorizontalScroll } from '@/shared/utils/horizontal-scroll';
import { initArabicDigitInputs } from '@/shared/utils/arabic-digits';

initProductIconTheme();
initDisplaySurfaceThemeEarly();
initSeasonalThemeEarly();
initUniversalHorizontalScroll();
initArabicDigitInputs();

// Native Mobile Bridge Initialization (Status bar, hardware back button, splash screen)
if (typeof window !== 'undefined') {
  import('@/shared/native/mobile-bridge').then(({ mobileBridge }) => {
    mobileBridge.initNativeApp();
  }).catch(() => {});

  // Request permanent storage persistence to protect IndexedDB & offline queues against eviction
  import('@/lib/storage-persistence').then(({ requestStoragePersistence }) => {
    void requestStoragePersistence();
  }).catch(() => {});
}

// Progressive Web App (PWA) Service Worker Registration for Cloud SaaS Offline Operation ONLY
// Never register a Service Worker inside Electron / Portable Desktop runtimes.
if (typeof window !== 'undefined' && 'serviceWorker' in navigator && !isElectronOrSelfContainedDesktop()) {
  if (import.meta.env.DEV) {
    // In local development, unregister any lingering service workers to avoid stale caches and ensure live updates
    navigator.serviceWorker.getRegistrations().then((registrations) => {
      for (const reg of registrations) {
        reg.unregister();
      }
    });
    if ('caches' in window) {
      caches.keys().then((names) => {
        for (const name of names) {
          caches.delete(name);
        }
      });
    }
  } else {
    import('workbox-window')
      .then(({ Workbox }) => {
        const swUrl = `/sw.js?v=${readBuildId() ?? Date.now()}`;
        const wb = new Workbox(swUrl, { scope: '/' });

        // INV-NO-FORCED-UPDATE-RELOAD: a deployed build must never interrupt
        // a live session. The generated worker self-activates (skipWaiting +
        // clientsClaim in vite.config.ts) so a device stuck on an old broken
        // worker recovers offline operation, but activation never reloads
        // the open page, and no update check runs on tab focus or
        // visibility. The new build's code applies on the next fresh
        // navigation or on a user-initiated reload, never on its own in
        // front of a cashier, a form, or a storefront popup.
        // INV-PWA-UPDATE-PROMPT: if a worker ever does wait, it is only
        // OFFERED. The 'waiting' event dispatches 'pwa-update-available'
        // (carrying this Workbox instance) for PwaUpdateBanner to show; only
        // the user's click in that banner reloads — never here.
        wb.addEventListener('waiting', () => {
          window.dispatchEvent(new CustomEvent('pwa-update-available', { detail: { workbox: wb } }));
        });

        wb.addEventListener('controlling', () => {
          // Broadcast update event silently without refreshing the window
          window.dispatchEvent(new CustomEvent('pwa-updated'));
        });

        wb.addEventListener('installed', (event) => {
          if (!event.isUpdate) {
            window.dispatchEvent(new CustomEvent('pwa-offline-ready'));
          }
        });

        // A registration failure means NO offline operation at all
        // (2026-12-23: a broken precache made the worker throw during
        // evaluation and the swallowed rejection hid it for days).
        // Report it to the server log; never show the user an error.
        import('@/lib/pwa-offline-shell').then(({ ensureOfflineShellReady }) => ensureOfflineShellReady(() => wb.register({ immediate: true }))).then((ready) => { if (ready) window.dispatchEvent(new CustomEvent('pwa-offline-ready')); }).catch((error: unknown) => { reportGlobalError(error, 'service-worker-register'); });
      })
      .catch((error: unknown) => {
        reportGlobalError(error, 'service-worker-register');
      });
  }
}

// Globally suppress intrusive browser autofill overlays on business ERP forms
if (typeof document !== 'undefined') {
  const suppressAutofill = (el: Element | null) => {
    if (!el) return;
    if (el instanceof HTMLFormElement) {
      if (!el.hasAttribute('autocomplete')) el.setAttribute('autocomplete', 'off');
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (!el.dataset.allowAutofill) {
        if (!el.getAttribute('autocomplete') || el.getAttribute('autocomplete') === 'on') {
          el.setAttribute('autocomplete', 'off');
        }
        el.setAttribute('data-lpignore', 'true');
        el.setAttribute('data-1p-ignore', 'true');
        el.setAttribute('data-form-type', 'other');
      }
    }
  };

  document.addEventListener('focusin', (e) => suppressAutofill(e.target as Element), true);
  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('form').forEach(suppressAutofill);
    document.querySelectorAll('input, textarea').forEach(suppressAutofill);
  });

  // Mobile & Touch-Emulation Stuck-Pointer & Drag-Lock Shield
  let isPointerDown = false;

  const clearStraySelection = () => {
    if (window.innerWidth <= 900) {
      const sel = window.getSelection();
      if (sel && sel.type === 'Range') {
        const active = document.activeElement;
        if (!active || (!active.matches('input, textarea') && !active.closest('[contenteditable="true"]'))) {
          sel.removeAllRanges();
        }
      }
    }
  };

  const handlePointerRelease = (e?: Event) => {
    if (isPointerDown) {
      isPointerDown = false;
      clearStraySelection();
      // If an element holds pointer capture, release it to prevent stuck drag
      if (e && 'pointerId' in e && e.target && 'releasePointerCapture' in (e.target as any)) {
        try {
          (e.target as any).releasePointerCapture((e as any).pointerId);
        } catch (_) {}
      }
    }
  };

  window.addEventListener('pointerdown', () => { isPointerDown = true; }, true);
  window.addEventListener('mousedown', () => { isPointerDown = true; }, true);
  window.addEventListener('touchstart', () => { isPointerDown = true; }, { passive: true, capture: true });

  window.addEventListener('pointerup', handlePointerRelease, true);
  window.addEventListener('mouseup', handlePointerRelease, true);
  window.addEventListener('touchend', handlePointerRelease, { passive: true, capture: true });
  window.addEventListener('touchcancel', handlePointerRelease, { passive: true, capture: true });
  window.addEventListener('pointercancel', handlePointerRelease, true);
  window.addEventListener('mouseleave', handlePointerRelease, true);
  window.addEventListener('blur', handlePointerRelease);

  // Active Drag-Lock Breaker: When cursor moves with buttons === 0, force-break any stuck drag state
  const checkButtonsState = (e: MouseEvent | PointerEvent) => {
    if (window.innerWidth <= 900 && e.buttons === 0) {
      if (isPointerDown) {
        handlePointerRelease(e);
        // Dispatch synthetic release to force any browser emulation layer to end the touch
        try {
          e.target?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
        } catch (_) {}
      }
      clearStraySelection();
    }
  };

  window.addEventListener('mousemove', checkButtonsState, { passive: true, capture: true });
  window.addEventListener('pointermove', checkButtonsState, { passive: true, capture: true });

  // Suppress accidental text selection & HTML5 drag-and-drop on mobile
  document.addEventListener('selectstart', (e) => {
    const target = (e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement) as HTMLElement | null;
    if (target && typeof target.closest === 'function' && !target.closest('input, textarea, [contenteditable="true"], .selectable-text')) {
      if (window.innerWidth <= 900) {
        e.preventDefault();
      }
    }
  });

  document.addEventListener('dragstart', (e) => {
    const target = (e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement) as HTMLElement | null;
    if (target && target.getAttribute('draggable') !== 'true' && !target.closest?.('[draggable="true"]')) {
      e.preventDefault();
    }
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <SilentErrorBoundary>
      <AppProviders>
        <ActivationGuard>
          <AppRouter />
        </ActivationGuard>
        <PwaUpdateBanner />
      </AppProviders>
    </SilentErrorBoundary>
  </React.StrictMode>
);
