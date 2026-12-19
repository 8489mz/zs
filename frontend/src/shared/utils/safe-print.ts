/**
 * Unified safe print-document opener + HTML escaping (Core Pack 3, Axis 4:
 * stored XSS through print surfaces).
 *
 * Every print surface that interpolates tenant/user data (business name,
 * customer name, product name, notes, references, ...) into an HTML string
 * MUST pass each interpolated value through {@link escapeHtml} and open the
 * document through {@link openSafePrintDocument}. Raw
 * Opening a blank window and writing markup into it from feature code is
 * banned by `frontend-xss-sinks.spec.ts` (qa:architecture).
 *
 * Why not `window.open(url, '_blank', 'noopener')`? With `noopener` the
 * browser returns `null`, so there is no handle left to write the generated
 * document into. Instead we open the blank window, immediately sever
 * `opener` (the print document can no longer reach back into the app
 * window), and only then write the (escaped) markup. The printed layout is
 * byte-for-byte the caller's HTML — this helper adds no wrapper, styles or
 * delays, so Carbon's fast print path and every existing receipt layout are
 * untouched.
 */

/** Escape a value for interpolation into HTML text or a quoted attribute. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface SafePrintDocumentOptions {
  /** `window.open` feature string, e.g. `'width=800,height=900'`. */
  windowFeatures?: string;
}

/**
 * Open `html` (a complete print document whose interpolated data the caller
 * has escaped with {@link escapeHtml}) in a new window with the opener link
 * severed before any markup is written.
 *
 * Returns the print window, or `null` when the browser blocked the popup —
 * callers keep their existing blocked-popup handling (toast / fallback).
 * Any auto-print behaviour stays in the document itself (the existing
 * inline `window.print()` scripts keep working unchanged) or with the
 * caller via the returned window (`focus()` / `print()` / `close()`).
 */
export function openSafePrintDocument(
  html: string,
  options: SafePrintDocumentOptions = {},
): Window | null {
  const printWindow = window.open("", "_blank", options.windowFeatures);
  if (!printWindow) return null;
  try {
    printWindow.opener = null;
  } catch {
    // Some embedded webviews expose a read-only opener; the escaped markup
    // is still safe to write, so never block printing over this.
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
  return printWindow;
}

const FORBIDDEN_FRAGMENT_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "form",
  "base",
  "link",
  "meta",
  "title",
  "frame",
  "frameset",
  "applet",
]);

const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "xlink:href",
  "action",
  "formaction",
  "poster",
]);

/**
 * Parse an HTML fragment into an inert, sanitized {@link DocumentFragment}
 * that can be appended to the live DOM without an `innerHTML` sink.
 *
 * The fragment is parsed in a detached `DOMParser` document (scripts never
 * run, subresources never load), then script-capable elements, inline event
 * handlers (`on*`) and `javascript:`/`vbscript:`/`data:text/html` URLs are
 * stripped before the nodes are imported. Legitimate print markup — styles,
 * tables, `data:` logo images — passes through unchanged, so layout and
 * html2canvas rendering are preserved. This is defence-in-depth for
 * fragments that are already built with {@link escapeHtml}; it is not a
 * substitute for escaping interpolated data.
 */
export function createSafeHtmlFragment(html: string): DocumentFragment {
  const parsed = new DOMParser().parseFromString(
    String(html ?? ""),
    "text/html",
  );
  for (const element of Array.from(parsed.querySelectorAll("*"))) {
    if (FORBIDDEN_FRAGMENT_TAGS.has(element.tagName.toLowerCase())) {
      element.remove();
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim().toLowerCase();
      if (
        name.startsWith("on") ||
        (URL_ATTRIBUTES.has(name) &&
          (value.startsWith("javascript:") ||
            value.startsWith("vbscript:") ||
            value.startsWith("data:text/html")))
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  }
  const fragment = document.createDocumentFragment();
  // DOMParser relocates a leading <style> into <head>; carry those styles
  // over first or print fragments (pdf.ts shell) would lose their layout.
  for (const node of Array.from(parsed.head.childNodes)) {
    if (node instanceof Element && node.tagName.toLowerCase() === "style") {
      fragment.appendChild(document.importNode(node, true));
    }
  }
  for (const node of Array.from(parsed.body.childNodes)) {
    fragment.appendChild(document.importNode(node, true));
  }
  return fragment;
}
