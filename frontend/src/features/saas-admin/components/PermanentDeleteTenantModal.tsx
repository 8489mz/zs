import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { StandardDialog } from "@/shared/components/StandardDialog";
import { Button } from "@/shared/ui/button";
import { saasAdminApi, type SaasTenantRow } from "../api/saas-admin.api";
import { getFriendlyApiErrorMessage } from "@/lib/api-error-message";

interface PermanentDeleteTenantModalProps {
  tenant: SaasTenantRow;
  onClose: () => void;
  onSuccess: (message: string) => void;
}

/*
 * Permanent purge of an archived tenant, available immediately after
 * archiving. Strong confirmation: exact slug + the typed phrase
 * «حذف نهائي» + super-admin password; the server re-checks all three
 * and refuses any tenant that is not archived.
 */
export function PermanentDeleteTenantModal({
  tenant,
  onClose,
  onSuccess,
}: PermanentDeleteTenantModalProps) {
  const queryClient = useQueryClient();
  const [slugConfirmation, setSlugConfirmation] = useState("");
  const [phrase, setPhrase] = useState("");
  const [password, setPassword] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const targetSlug = String(tenant.slug || "")
    .trim()
    .toLowerCase();
  const isFormValid =
    slugConfirmation.trim().toLowerCase() === targetSlug &&
    phrase.trim() === "حذف نهائي" &&
    password.trim().length > 0;

  const purgeMutation = useMutation({
    mutationFn: () =>
      saasAdminApi.purgeTenant(tenant.id, {
        superAdminPassword: password.trim(),
        slugConfirmation: slugConfirmation.trim(),
        permanentConfirmation: phrase.trim(),
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["saas-admin-tenants"] });
      onSuccess(res.message || "تم حذف النسخة نهائياً.");
      onClose();
    },
    onError: (err) => {
      setErrorMessage(
        getFriendlyApiErrorMessage(
          err,
          "فشل الحذف النهائي. تأكد من المعرّف وعبارة التأكيد وكلمة مرور السوبر أدمن.",
        ),
      );
    },
  });

  const inputStyle = {
    width: "100%",
    height: "40px",
    padding: "0 12px",
    borderRadius: "8px",
    border: "1px solid #cbd5e1",
    fontSize: "14px",
    boxSizing: "border-box",
  } as const;

  return (
    <StandardDialog
      open={true}
      onClose={onClose}
      title="حذف نهائي للنسخة المؤرشفة"
      subtitle={`حذف «${tenant.businessName || tenant.slug}» وكل بياناتها نهائياً الآن، بلا استرجاع`}
      width="min(560px, 95vw)"
      minHeight="auto"
      bodyStyle={{
        padding: "18px 22px",
        display: "flex",
        flexDirection: "column",
        gap: "14px",
        textAlign: "right",
        direction: "rtl",
      }}
      footerActions={
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: "10px",
            width: "100%",
          }}
        >
          <Button
            type="button"
            variant="secondary"
            onClick={onClose}
            disabled={purgeMutation.isPending}
          >
            تراجع
          </Button>
          <Button
            type="button"
            onClick={() => purgeMutation.mutate()}
            disabled={purgeMutation.isPending || !isFormValid}
            style={{
              background:
                isFormValid && !purgeMutation.isPending ? "#dc2626" : "#94a3b8",
              color: "#fff",
            }}
          >
            {purgeMutation.isPending
              ? "جاري الحذف النهائي..."
              : "حذف نهائي بلا استرجاع"}
          </Button>
        </div>
      }
    >
      <div
        role="alert"
        style={{
          padding: "12px 14px",
          background: "#fef2f2",
          border: "1px solid #fca5a5",
          borderRadius: "8px",
          color: "#991b1b",
          fontSize: "13px",
          fontWeight: 700,
          lineHeight: 1.7,
        }}
      >
        تحذير أخير: ستُحذف النسخة وقاعدة بياناتها وسجلاتها ومستخدموها نهائياً
        الآن، ولن يمكن استرجاعها من النظام.
      </div>
      {errorMessage && (
        <div
          role="alert"
          style={{
            padding: "10px 14px",
            background: "#fef2f2",
            border: "1px solid #fca5a5",
            borderRadius: "8px",
            color: "#b91c1c",
            fontSize: "13px",
            fontWeight: 700,
          }}
        >
          {errorMessage}
        </div>
      )}
      <label
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "6px",
          fontSize: "13px",
          fontWeight: 700,
        }}
      >
        اكتب معرّف النسخة بالضبط: <code dir="ltr">{tenant.slug}</code>
        <input
          value={slugConfirmation}
          onChange={(e) => setSlugConfirmation(e.target.value)}
          placeholder={tenant.slug}
          autoComplete="off"
          style={inputStyle}
        />
      </label>
      <label
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "6px",
          fontSize: "13px",
          fontWeight: 700,
        }}
      >
        اكتب عبارة التأكيد: حذف نهائي
        <input
          value={phrase}
          onChange={(e) => setPhrase(e.target.value)}
          placeholder="حذف نهائي"
          autoComplete="off"
          style={inputStyle}
        />
      </label>
      <label
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "6px",
          fontSize: "13px",
          fontWeight: 700,
        }}
      >
        كلمة مرور السوبر أدمن
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="كلمة مرور السوبر أدمن"
          autoComplete="new-password"
          style={inputStyle} data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
      </label>
    </StandardDialog>
  );
}
