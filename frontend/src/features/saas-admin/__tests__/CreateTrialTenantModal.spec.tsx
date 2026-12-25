import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { saasAdminApi } from "../api/saas-admin.api";
import { CreateTrialTenantModal } from "../components/CreateTrialTenantModal";

vi.mock("../api/saas-admin.api", () => ({
  saasAdminApi: {
    createTrialTenant: vi.fn(),
  },
}));

describe("CreateTrialTenantModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the server reason when tenant creation fails instead of failing silently", async () => {
    vi.mocked(saasAdminApi.createTrialTenant).mockRejectedValue(
      Object.assign(new Error("اسم النسخة مستخدم بالفعل."), { status: 400 }),
    );
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <CreateTrialTenantModal
          open
          onClose={vi.fn()}
          featurePlans={[{ id: "plan_ultimate", name_ar: "متكاملة" }]}
          onShareWelcome={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByPlaceholderText("مثال: سوبر ماركت النور"), {
      target: { value: "متجر تجريبي" },
    });
    fireEvent.change(screen.getByPlaceholderText("مثال: al-nour-market"), {
      target: { value: "emad" },
    });
    fireEvent.change(screen.getByPlaceholderText("مثال: محمد أحمد"), {
      target: { value: "عماد" },
    });
    fireEvent.change(screen.getByPlaceholderText("مثال: 01018017523"), {
      target: { value: "01000000000" },
    });
    fireEvent.change(screen.getByPlaceholderText("owner@example.com"), {
      target: { value: "owner@example.com" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /إنشاء النسخة التجريبية/ }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "اسم النسخة مستخدم بالفعل.",
    );
  });
});
