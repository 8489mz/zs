import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ActionConfirmDialog } from "./action-confirm-dialog";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_k: string, d?: string) => d ?? _k,
    i18n: { language: "ar" },
  }),
}));

// INV-CANCEL-REASON-TEXT-VISIBLE: owner device photo 2026-12-26 — typing in
// the invoice-cancel reason box lit the confirm button but the typed text
// itself was invisible/faint and the box border could not be seen. The
// reason textarea (and the keyword input beside it) must carry explicit
// dark text on white with a visible border, like the manager-pin input.
describe("ActionConfirmDialog reason visibility (INV-CANCEL-REASON-TEXT-VISIBLE)", () => {
  it("reason textarea shows typed text with explicit dark color and visible border", () => {
    render(
      <ActionConfirmDialog
        open
        title="تأكيد إلغاء فاتورة البيع"
        confirmLabel="نعم، إلغاء الفاتورة"
        reasonRequired
        reasonLabel="سبب إلغاء الفاتورة"
        reasonPlaceholder="مثال: تم تسجيل الفاتورة بالخطأ"
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText(
      "مثال: تم تسجيل الفاتورة بالخطأ",
    ) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "اتسجلت بالغلط" } });
    expect(box.value).toBe("اتسجلت بالغلط");
    expect(box.style.color).toBe("rgb(15, 23, 42)");
    expect(box.style.background).toBe("rgb(255, 255, 255)");
    expect(box.style.border).toContain("1.5px solid");
    expect(box.style.border).toContain("rgb(148, 163, 184)");
  });
});
