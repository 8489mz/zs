/* Core Pack 3 Axis 4: stored-XSS print surfaces. Tenant/user data printed
 * through openSafePrintDocument must be inert text, never markup, and the
 * print window must not keep a live opener link back into the app. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSafeHtmlFragment,
  escapeHtml,
  openSafePrintDocument,
} from "./safe-print";

describe("escapeHtml", () => {
  it("escapes every HTML-significant character", () => {
    expect(escapeHtml(`<img src=x onerror="alert('1')">&`)).toBe(
      "&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;",
    );
  });

  it("renders null/undefined as empty and stringifies numbers", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(0)).toBe("0");
    expect(escapeHtml(42.5)).toBe("42.5");
  });

  it("leaves ordinary Arabic business text untouched", () => {
    expect(escapeHtml("محل النور للتجارة")).toBe("محل النور للتجارة");
  });
});

describe("openSafePrintDocument", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("severs opener before writing the document verbatim", () => {
    const order: string[] = [];
    const fakeWindow: Record<string, unknown> = {
      document: {
        open: () => order.push("open"),
        write: (html: string) => order.push(`write:${html}`),
        close: () => order.push("close"),
      },
    };
    Object.defineProperty(fakeWindow, "opener", {
      set(value: unknown) {
        order.push(`opener=${String(value)}`);
      },
    });
    const openSpy = vi
      .spyOn(window, "open")
      .mockReturnValue(fakeWindow as unknown as Window);

    const html = "<html><body>إيصال</body></html>";
    const result = openSafePrintDocument(html, {
      windowFeatures: "width=800,height=750",
    });

    expect(result).toBe(fakeWindow);
    expect(openSpy).toHaveBeenCalledWith("", "_blank", "width=800,height=750");
    expect(order).toEqual(["opener=null", "open", `write:${html}`, "close"]);
  });

  it("returns null when the popup is blocked so callers keep their fallback", () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    expect(openSafePrintDocument("<html></html>")).toBeNull();
  });

  it("still prints when opener is read-only (embedded webview)", () => {
    const write = vi.fn();
    const fakeWindow = {
      document: { open: vi.fn(), write, close: vi.fn() },
    };
    Object.defineProperty(fakeWindow, "opener", {
      set() {
        throw new Error("read-only");
      },
    });
    vi.spyOn(window, "open").mockReturnValue(fakeWindow as unknown as Window);

    expect(openSafePrintDocument("<html></html>")).toBe(fakeWindow);
    expect(write).toHaveBeenCalledWith("<html></html>");
  });
});

describe("createSafeHtmlFragment", () => {
  it("strips scripts, event handlers and javascript: URLs, keeps print markup", () => {
    const host = document.createElement("div");
    host.appendChild(
      createSafeHtmlFragment(
        "<style>.a{color:#000}</style>" +
          '<div class="a" onclick="alert(1)">فاتورة</div>' +
          "<script>alert(2)</script>" +
          '<img src="data:image/png;base64,AAAA" onerror="alert(3)" alt="logo" />' +
          '<a href="javascript:alert(4)">رابط</a>' +
          '<iframe src="https://example.invalid"></iframe>',
      ),
    );

    expect(host.querySelector("script")).toBeNull();
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.querySelector("style")?.textContent).toContain(
      ".a{color:#000}",
    );
    expect(host.querySelector("div")?.textContent).toBe("فاتورة");
    expect(host.querySelector("div")?.hasAttribute("onclick")).toBe(false);
    expect(host.querySelector("img")?.getAttribute("src")).toContain(
      "data:image/png",
    );
    expect(host.querySelector("img")?.hasAttribute("onerror")).toBe(false);
    expect(host.querySelector("a")?.hasAttribute("href")).toBe(false);
  });
});
