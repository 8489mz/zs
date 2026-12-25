import { useTranslation } from "react-i18next";
import { stripInternalTxTag } from "../utils/van-note-display.utils";
import { Fragment, useState, useMemo } from "react";
import { CurrencySymbol } from "@/shared/ui/currency-symbol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/shared/ui/button";
import { StandardDialog } from "@/shared/components/StandardDialog";
import { RefreshCwIcon } from "@/shared/components/icons/AppIcons";
import { toast } from "@/shared/components/system-alert";
import {
  vanSalesApi,
  type VanTripSummary,
  type OpenTripsCashKpi,
  type AllTripsCashKpi,
  type VanDayCashKpi,
  type TripAdminDetails,
  type VanTripExpense,
  type VanPackagingMovement,
} from "../api/van-sales.api";
import { AdminSettleTripModal } from "./AdminSettleTripModal";
import { resolveCountBadge } from "@/shared/utils/count-badge";
import { formatVanDateTime, formatVanTime } from "../utils/van-clock";
import { VanTripVisitsSection } from "./VanTripVisitsSection";
import { VanTripKpiSummary } from "./VanTripKpiSummary";
import { vanRepColor } from "../utils/van-rep-color";

export function VanTripsTab() {
  const { t: __t } = useTranslation();
  const queryClient = useQueryClient();
  const [tripStatusFilter, setTripStatusFilter] = useState<string>("");
  const [selectedTripId, setSelectedTripId] = useState<number | null>(null);
  const [expandedSaleId, setExpandedSaleId] = useState<number | null>(null);
  const [settlingTripId, setSettlingTripId] = useState<number | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // INV-MONEY-4-INDICATORS (4b): the envelope carries the page AND the
  // server-side open-trips KPI. The cards below render `kpi` — never a
  // client-side sum over the fetched (status-filtered, 50-row-capped)
  // list, which is what showed 1,260 instead of 2,120 live on emad.
  const {
    data: tripsData,
    isLoading: isTripsLoading,
    isError: isTripsError,
    refetch: refetchTrips,
  } = useQuery<{
    trips: VanTripSummary[];
    kpi: OpenTripsCashKpi;
    allTripsKpi: AllTripsCashKpi;
    dayKpi: VanDayCashKpi;
    timezone?: string;
  }>({
    queryKey: ["van-sales-admin-trips", tripStatusFilter],
    queryFn: () =>
      vanSalesApi.listAdminTrips({ status: tripStatusFilter || undefined }),
    refetchInterval: 25000,
  });
  const trips: VanTripSummary[] = tripsData?.trips ?? [];
  const kpi: OpenTripsCashKpi | undefined = tripsData?.kpi;
  // INV-MONEY-4-INDICATORS (4d): the settled/all-trips total from the
  // same envelope — rendered beside the open-only cards, never
  // re-summed from the fetched rows, so a settled fleet never reads
  // as "no van sales" when the open KPI drops to 0.00.
  const allTripsKpi: AllTripsCashKpi | undefined = tripsData?.allTripsKpi;
  const dayKpi: VanDayCashKpi | undefined = tripsData?.dayKpi;

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["van-sales-admin-trips"] }),
        refetchTrips(),
      ]);
      await new Promise((r) => setTimeout(r, 450));
      toast.success("تم تحديث رحلات التوزيع بنجاح");
    } catch {
      toast.error("حدث خطأ أثناء تحديث البيانات");
    } finally {
      setIsRefreshing(false);
    }
  };

  // Query for trip details when a trip is selected
  const { data: tripDetails, isLoading: isDetailsLoading } =
    useQuery<TripAdminDetails>({
      queryKey: ["van-trip-admin-details", selectedTripId],
      queryFn: () => vanSalesApi.getTripDetails(selectedTripId!),
      enabled: Boolean(selectedTripId),
      // INV-VAN-TRIP-DETAILS-DIALOG-FRESH: refetch on dialog open —
      // the app QueryClient keeps queries fresh for five minutes and
      // never refetches on window focus, so without this a reopened
      // dialog serves the cached pre-dispatch loaded amount.
      refetchOnMount: "always",
    });

  // Query for admin trip expenses
  // Query for admin trip expenses
  const { data: adminExpensesData } = useQuery({
    queryKey: ["van-admin-trip-expenses", selectedTripId],
    queryFn: () =>
      selectedTripId
        ? vanSalesApi.getAdminTripExpenses(selectedTripId)
        : Promise.resolve({ expenses: [], totalExpenses: 0 }),
    enabled: Boolean(selectedTripId),
  });
  const adminExpenses: VanTripExpense[] = useMemo(() => {
    if (!adminExpensesData) return [];
    if (Array.isArray(adminExpensesData)) return adminExpensesData;
    return (adminExpensesData as any).expenses || [];
  }, [adminExpensesData]);

  // Query for admin trip packaging movements
  const { data: adminPackagingData } = useQuery({
    queryKey: ["van-admin-trip-packaging", selectedTripId],
    queryFn: () =>
      selectedTripId
        ? vanSalesApi.getAdminTripPackaging(selectedTripId)
        : Promise.resolve([]),
    enabled: Boolean(selectedTripId),
  });
  const adminPackaging: VanPackagingMovement[] = useMemo(() => {
    if (!adminPackagingData) return [];
    if (Array.isArray(adminPackagingData)) return adminPackagingData;
    return (adminPackagingData as any).movements || [];
  }, [adminPackagingData]);

  // Tenant timezone from the admin responses (list/detail); the
  // util falls back to stored/settings/Africa-Cairo. Trip times
  // never render in the supervisor device timezone.
  const vanTimezone = tripDetails?.timezone || tripsData?.timezone;

  // Chronological journey trail of the van trip
  const chronologicalTrail = useMemo(() => {
    if (!tripDetails) return [];
    const events: {
      id: string;
      type: "sale" | "collection" | "expense" | "packaging";
      time: string;
      title: string;
      subtitle: string;
      amount?: number;
      gpsLat?: number;
      gpsLng?: number;
      badge: string;
      badgeBg: string;
      badgeColor: string;
    }[] = [];

    for (const s of tripDetails.sales) {
      events.push({
        id: `sale-${s.id}`,
        type: "sale",
        time: s.createdAt,
        title: `فاتورة بيع #${s.docNo} - ${s.customerName || "عميل نقدي"}`,
        subtitle: `طريقة الدفع: ${s.paymentMethod === "cash" ? "نقدي" : s.paymentMethod === "credit" ? "آجل" : s.paymentMethod === "instapay" ? "إنستاباي" : s.paymentMethod === "vodafone_cash" ? "فودافون كاش" : s.paymentMethod === "card" ? "بطاقة" : "مجزأ"}${s.isCreditOverridden ? " • تم الاعتماد الاستثنائي لسقف الائتمان بالـ PIN" : ""}`,
        amount: s.total,
        gpsLat: s.deliveryGpsLat,
        gpsLng: s.deliveryGpsLng,
        badge:
          s.paymentMethod === "cash"
            ? "بيع كاش"
            : s.paymentMethod === "credit"
              ? "بيع آجل"
              : s.paymentMethod === "instapay"
                ? "بيع إنستاباي"
                : s.paymentMethod === "vodafone_cash"
                  ? "بيع فودافون كاش"
                  : s.paymentMethod === "card"
                    ? "بيع بطاقة"
                    : "بيع مجزأ",
        badgeBg: s.paymentMethod === "cash" ? "#dcfce7" : "#fef3c7",
        badgeColor: s.paymentMethod === "cash" ? "#15803d" : "#b45309",
      });
    }

    for (const c of tripDetails.collections) {
      events.push({
        id: `col-${c.id}`,
        type: "collection",
        time: c.createdAt,
        title: `سند تحصيل نقدي - ${c.customerName}`,
        subtitle: stripInternalTxTag(c.note) || "تحصيل من حساب العميل",
        amount: c.amount,
        gpsLat: c.gpsLat,
        gpsLng: c.gpsLng,
        badge: "تحصيل كاش",
        badgeBg: "#e0f2fe",
        badgeColor: "#0369a1",
      });
    }

    for (const exp of adminExpenses) {
      events.push({
        id: `exp-${exp.id}`,
        type: "expense",
        time: exp.createdAt,
        title: `مصروف رحلة: ${exp.expenseType === "fuel" ? "وقود" : exp.expenseType === "toll" ? "كارتة" : exp.expenseType === "maintenance" ? "صيانة" : "إكراميات"}`,
        subtitle:
          (exp as any).notes ||
          (exp as any).description ||
          "مصروف ميداني للسيارة",
        amount: -exp.amount,
        badge: "مصروف",
        badgeBg: "#fee2e2",
        badgeColor: "#b91c1c",
      });
    }

    for (const pkg of adminPackaging) {
      const pType = (pkg as any).packageType || (pkg as any).packagingType;
      const delivered = (pkg as any).deliveredQty ?? (pkg as any).qtyOut ?? 0;
      const returned = (pkg as any).returnedQty ?? (pkg as any).qtyIn ?? 0;
      events.push({
        id: `pkg-${pkg.id}`,
        type: "packaging",
        time: pkg.createdAt,
        title: `حركة فوارغ: ${pType === "crate_plastic" || pType === "plastic_crate" ? "صناديق بلاستيك" : "بالتات/أسطوانات"}`,
        subtitle: `${pkg.customerName ? `عميل: ${pkg.customerName} • ` : ""}صادر: ${delivered} | وارد: ${returned}`,
        badge: "فوارغ",
        badgeBg: "#f3e8ff",
        badgeColor: "#7e22ce",
      });
    }

    return events.sort(
      (a, b) => new Date(a.time).getTime() - new Date(b.time).getTime(),
    );
  }, [tripDetails, adminExpenses, adminPackaging]);

  // The open-trips count comes from the server KPI too: counting the
  // fetched page would miss open trips beyond the 50-row cap.
  const activeTripsCount = kpi?.openTripsCount;

  const openGoogleMaps = (lat: number, lng: number) => {
    window.open(
      `https://www.google.com/maps?q=${lat},${lng}`,
      "_blank",
      "noopener,noreferrer",
    );
  };

  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: "16px" }}
      dir="rtl"
    >
      {/* KPI Metrics */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          gap: "14px",
        }}
      >
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "16px",
            border: "1px solid #e2e8f0",
            boxShadow: "0 1px 3px rgba(0,0,0,0.02)",
          }}
        >
          <span
            style={{
              fontSize: "12px",
              fontWeight: 700,
              color: "#64748b",
              display: "block",
            }}
          >
            {__t(
              "delivery_reps.van_trips_tab.s0",
              __t(
                "delivery_reps.van_trips_tab.s0",
                "إجمالي مبيعات سيارات الفان (الرحلات المفتوحة فقط)",
              ),
            )}
          </span>
          <span
            style={{
              fontSize: "22px",
              fontWeight: 800,
              color: "#0f172a",
              display: "block",
              marginTop: "4px",
            }}
          >
            {isTripsLoading || !kpi ? "—" : kpi.salesAmount.toFixed(2)}{" "}
            <span style={{ fontSize: "13px", color: "#94a3b8" }}>
              <CurrencySymbol />
            </span>
          </span>
        </div>

        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "16px",
            border: "1px solid #e2e8f0",
            boxShadow: "0 1px 3px rgba(0,0,0,0.02)",
          }}
        >
          <span
            style={{
              fontSize: "12px",
              fontWeight: 700,
              color: "#16a34a",
              display: "block",
            }}
          >
            {__t(
              "delivery_reps.van_trips_tab.s1",
              __t(
                "delivery_reps.van_trips_tab.s1",
                "إجمالي النقدية المحصلة (كاش) (الرحلات المفتوحة فقط)",
              ),
            )}
          </span>
          <span
            style={{
              fontSize: "22px",
              fontWeight: 800,
              color: "#15803d",
              display: "block",
              marginTop: "4px",
            }}
          >
            {isTripsLoading || !kpi ? "—" : kpi.cashCollected.toFixed(2)}{" "}
            <span style={{ fontSize: "13px", color: "#86efac" }}>
              <CurrencySymbol />
            </span>
          </span>
        </div>

        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "16px",
            border: "1px solid #e2e8f0",
            boxShadow: "0 1px 3px rgba(0,0,0,0.02)",
          }}
        >
          <span
            style={{
              fontSize: "12px",
              fontWeight: 700,
              color: "#4338ca",
              display: "block",
            }}
          >
            {__t(
              "delivery_reps.van_trips_tab.s2",
              __t(
                "delivery_reps.van_trips_tab.s2",
                "إجمالي البضاعة المشحونة بالفان (الرحلات المفتوحة فقط)",
              ),
            )}
          </span>
          <span
            style={{
              fontSize: "22px",
              fontWeight: 800,
              color: "#312e81",
              display: "block",
              marginTop: "4px",
            }}
          >
            {isTripsLoading || !kpi ? "—" : kpi.loadedAmount.toFixed(2)}{" "}
            <span style={{ fontSize: "13px", color: "#a5b4fc" }}>
              <CurrencySymbol />
            </span>
          </span>
        </div>

        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "16px",
            border: "1px solid #e2e8f0",
            boxShadow: "0 1px 3px rgba(0,0,0,0.02)",
          }}
        >
          <span
            style={{
              fontSize: "12px",
              fontWeight: 700,
              color: "#d97706",
              display: "block",
            }}
          >
            {__t(
              "delivery_reps.van_trips_tab.s3",
              __t(
                "delivery_reps.van_trips_tab.s3",
                "السيارات في خط السير الآن",
              ),
            )}
          </span>
          <span
            style={{
              fontSize: "22px",
              fontWeight: 800,
              color: "#b45309",
              display: "block",
              marginTop: "4px",
            }}
          >
            {activeTripsCount ?? "—"}{" "}
            <span
              style={{ fontSize: "12px", color: "#f59e0b", fontWeight: 600 }}
            >
              {__t(
                "delivery_reps.van_trips_tab.s4",
                __t("delivery_reps.van_trips_tab.s4", "رحلات مفتوحة"),
              )}
            </span>
          </span>
        </div>
      </div>

      {/* All-trips totals (INV-MONEY-4-INDICATORS 4d): the settled /
      all-trips sales + cash beside the open-only cards above. The
      open-only cards keep their meaning; this row is the one that
      still shows money once every trip is settled. */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(2, 1fr)",
          gap: "14px",
        }}
      >
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "16px",
            border: "1px solid #e2e8f0",
            boxShadow: "0 1px 3px rgba(0,0,0,0.02)",
          }}
        >
          <span
            style={{
              fontSize: "12px",
              fontWeight: 700,
              color: "#64748b",
              display: "block",
            }}
          >
            {__t(
              "delivery_reps.van_trips_tab.s115",
              __t(
                "delivery_reps.van_trips_tab.s115",
                "إجمالي مبيعات سيارات الفان (كل الرحلات)",
              ),
            )}
          </span>
          <span
            style={{
              fontSize: "22px",
              fontWeight: 800,
              color: "#0f172a",
              display: "block",
              marginTop: "4px",
            }}
          >
            {isTripsLoading || !allTripsKpi
              ? "—"
              : allTripsKpi.salesAmount.toFixed(2)}{" "}
            <span style={{ fontSize: "13px", color: "#94a3b8" }}>
              <CurrencySymbol />
            </span>
          </span>
          <span
            style={{
              fontSize: "11px",
              fontWeight: 600,
              color: "#94a3b8",
              display: "block",
              marginTop: "2px",
            }}
          >
            {isTripsLoading || !allTripsKpi
              ? "—"
              : `${allTripsKpi.settledTripsCount} رحلة مغلقة من أصل ${allTripsKpi.tripsCount}`}
          </span>
        </div>

        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "16px",
            border: "1px solid #e2e8f0",
            boxShadow: "0 1px 3px rgba(0,0,0,0.02)",
          }}
        >
          <span
            style={{
              fontSize: "12px",
              fontWeight: 700,
              color: "#16a34a",
              display: "block",
            }}
          >
            {__t(
              "delivery_reps.van_trips_tab.s116",
              __t(
                "delivery_reps.van_trips_tab.s116",
                "إجمالي النقدية المحصلة (كاش) (كل الرحلات)",
              ),
            )}
          </span>
          <span
            style={{
              fontSize: "22px",
              fontWeight: 800,
              color: "#15803d",
              display: "block",
              marginTop: "4px",
            }}
          >
            {isTripsLoading || !allTripsKpi
              ? "—"
              : allTripsKpi.cashCollected.toFixed(2)}{" "}
            <span style={{ fontSize: "13px", color: "#86efac" }}>
              <CurrencySymbol />
            </span>
          </span>
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          gap: "14px",
        }}
      >
        {[
          ["إجمالي مبيعات نقطة البيع اليوم", dayKpi?.posSalesTotal],
          ["رصيد أول اليوم (وردية الكاشير)", dayKpi?.openingCash],
          ["إجمالي نقدية اليوم", dayKpi?.dayCashTotal],
        ].map(([label, value]) => (
          <div
            key={String(label)}
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              padding: "16px",
              border: "1px solid #e2e8f0",
            }}
          >
            <span
              style={{
                fontSize: "12px",
                fontWeight: 700,
                color: "#64748b",
                display: "block",
              }}
            >
              {label}
            </span>
            <span
              style={{
                fontSize: "22px",
                fontWeight: 800,
                color: "#0f172a",
                display: "block",
                marginTop: "4px",
              }}
            >
              {isTripsLoading || value == null ? "—" : Number(value).toFixed(2)}{" "}
              <CurrencySymbol />
            </span>
          </div>
        ))}
      </div>
      {/* Filters Bar */}
      <div
        style={{
          background: "#ffffff",
          padding: "12px 16px",
          borderRadius: "12px",
          border: "1px solid #e2e8f0",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
            {__t(
              "delivery_reps.van_trips_tab.s5",
              __t("delivery_reps.van_trips_tab.s5", "تصفية حسب الحالة:"),
            )}
          </span>
          <div style={{ display: "flex", gap: "6px" }}>
            {[
              {
                label: __t(
                  "delivery_reps.van_trips_tab.s6",
                  __t("delivery_reps.van_trips_tab.s6", "كافة الرحلات"),
                ),
                value: "",
              },
              {
                label: __t(
                  "delivery_reps.van_trips_tab.s7",
                  __t("delivery_reps.van_trips_tab.s7", "مفتوحة بالشارع"),
                ),
                value: "open",
              },
              {
                label: __t(
                  "delivery_reps.van_trips_tab.s8",
                  __t("delivery_reps.van_trips_tab.s8", "تمت التصفية والإغلاق"),
                ),
                value: "settled",
              },
            ].map((f) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setTripStatusFilter(f.value)}
                style={{
                  padding: "6px 12px",
                  borderRadius: "7px",
                  fontSize: "12px",
                  fontWeight: 600,
                  border: "none",
                  cursor: "pointer",
                  background:
                    tripStatusFilter === f.value ? "#170e5e" : "#f1f5f9",
                  color: tripStatusFilter === f.value ? "#ffffff" : "#475569",
                  transition: "none",
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          <span style={{ fontSize: "12px", color: "#94a3b8", fontWeight: 600 }}>
            {__t(
              "delivery_reps.van_trips_tab.s9",
              __t("delivery_reps.van_trips_tab.s9", "إجمالي السجلات:"),
            )}{" "}
            {resolveCountBadge({
              isUnknown: isTripsLoading || isTripsError,
              count: trips.length,
            })}
          </span>
          <Button
            variant="secondary"
            disabled={isRefreshing}
            style={{
              fontSize: "12px",
              display: "flex",
              alignItems: "center",
              gap: "6px",
              cursor: isRefreshing ? "wait" : "pointer",
              opacity: isRefreshing ? 0.75 : 1,
            }}
            onClick={handleManualRefresh}
            title={__t(
              "delivery_reps.van_trips_tab.s10",
              __t(
                "delivery_reps.van_trips_tab.s10",
                "تحديث قائمة رحلات التوزيع من السيرفر",
              ),
            )}
          >
            <RefreshCwIcon
              size={13}
              className={isRefreshing ? "spin-animation" : undefined}
              style={
                isRefreshing
                  ? { animation: "spin 0.75s linear infinite" }
                  : undefined
              }
            />
            {isRefreshing
              ? __t(
                  "delivery_reps.van_trips_tab.s11",
                  __t("delivery_reps.van_trips_tab.s11", "جارٍ التحديث..."),
                )
              : __t(
                  "delivery_reps.van_trips_tab.s12",
                  __t("delivery_reps.van_trips_tab.s12", "تحديث"),
                )}
          </Button>
        </div>
      </div>

      {/* Trips Table (Zero Horizontal Scroll Standard) */}
      <div
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          border: "1px solid #e2e8f0",
          overflowX: "auto",
          boxShadow: "0 1px 3px rgba(0,0,0,0.02)",
          width: "100%",
          boxSizing: "border-box",
        }}
      >
        {isTripsLoading ? (
          <div
            style={{
              padding: "60px",
              textAlign: "center",
              color: "#64748b",
              fontWeight: 700,
            }}
          >
            {__t(
              "delivery_reps.van_trips_tab.s13",
              __t(
                "delivery_reps.van_trips_tab.s13",
                "جاري تحميل رحلات التوزيع...",
              ),
            )}
          </div>
        ) : trips.length === 0 ? (
          <div
            style={{
              padding: "60px",
              textAlign: "center",
              color: "#64748b",
              fontWeight: 600,
            }}
          >
            {__t(
              "delivery_reps.van_trips_tab.s14",
              __t(
                "delivery_reps.van_trips_tab.s14",
                "لا توجد رحلات توزيع مسجلة مطابقة للفلاتر.",
              ),
            )}
          </div>
        ) : (
          <table
            style={{
              width: "100%",
              minWidth: 920,
              borderCollapse: "collapse",
              textAlign: "right",
              fontSize: "12px",
              tableLayout: "fixed",
            }}
          >
            <colgroup>
              <col style={{ width: "4%" }} />
              <col style={{ width: "13%" }} />
              <col style={{ width: "9%" }} />
              <col style={{ width: "8%" }} />
              <col style={{ width: "7%" }} />
              <col style={{ width: "7.5%" }} />
              <col style={{ width: "7.5%" }} />
              <col style={{ width: "7.5%" }} />
              <col style={{ width: "5.5%" }} />
              <col style={{ width: "9%" }} />
              <col style={{ width: "22%" }} />
            </colgroup>
            <thead>
              <tr
                style={{
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                  color: "#475569",
                }}
              >
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    textAlign: "center",
                    fontSize: "11.5px",
                  }}
                >
                  #
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s15",
                    __t("delivery_reps.van_trips_tab.s15", "المندوب والمركبة"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s16",
                    __t("delivery_reps.van_trips_tab.s16", "الوردية والعداد"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s17",
                    __t("delivery_reps.van_trips_tab.s17", "المستودع"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    textAlign: "center",
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s18",
                    __t("delivery_reps.van_trips_tab.s18", "الحالة"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    textAlign: "center",
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s19",
                    __t("delivery_reps.van_trips_tab.s19", "المحمّل"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    textAlign: "center",
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s20",
                    __t("delivery_reps.van_trips_tab.s20", "المبيعات"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    textAlign: "center",
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s21",
                    __t("delivery_reps.van_trips_tab.s21", "المحصّل"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    textAlign: "center",
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s22",
                    __t("delivery_reps.van_trips_tab.s22", "عجز / زيادة"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s23",
                    __t("delivery_reps.van_trips_tab.s23", "التاريخ والتوقيت"),
                  )}
                </th>
                <th
                  style={{
                    padding: "9px 6px",
                    fontWeight: 700,
                    textAlign: "center",
                    fontSize: "11.5px",
                  }}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s24",
                    __t("delivery_reps.van_trips_tab.s24", "الإجراءات"),
                  )}
                </th>
              </tr>
            </thead>
            <tbody>
              {trips.map((t) => (
                <tr key={t.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                  <td
                    style={{
                      padding: "8px 6px",
                      fontFamily: "monospace",
                      fontWeight: 800,
                      color: "#0f172a",
                      textAlign: "center",
                      fontSize: "11.5px",
                    }}
                  >
                    #{t.id}
                  </td>
                  <td style={{ padding: "8px 6px" }}>
                    <div
                      style={{
                        fontWeight: 800,
                        color: vanRepColor(t.repId).fg,
                        background: vanRepColor(t.repId).bg,
                        borderRadius: "6px",
                        padding: "1px 7px",
                        display: "inline-block",
                        fontSize: "12px",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {t.repName}
                    </div>
                    <div
                      style={{
                        display: "flex",
                        gap: "4px",
                        alignItems: "center",
                        marginTop: "2px",
                        flexWrap: "wrap",
                      }}
                    >
                      {t.vehiclePlate ? (
                        <span
                          style={{
                            fontSize: "10px",
                            background: "#f0f9ff",
                            color: "#0284c7",
                            border: "1px solid #bae6fd",
                            padding: "0 4px",
                            borderRadius: "4px",
                            fontWeight: 700,
                            whiteSpace: "nowrap",
                          }}
                        >
                          {t.vehiclePlate}
                        </span>
                      ) : null}
                      <span
                        style={{
                          fontSize: "10.5px",
                          color: "#64748b",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {t.vanLocationName}
                      </span>
                    </div>
                  </td>
                  <td style={{ padding: "8px 6px" }}>
                    <div
                      style={{
                        fontWeight: 600,
                        color: "#334155",
                        fontSize: "11.5px",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {t.shiftName ||
                        __t(
                          "delivery_reps.van_trips_tab.s25",
                          __t(
                            "delivery_reps.van_trips_tab.s25",
                            "وردية أساسية",
                          ),
                        )}
                    </div>
                    {t.startOdometer !== undefined && (
                      <div
                        style={{
                          fontSize: "10px",
                          color: "#64748b",
                          fontFamily: "monospace",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {__t(
                          "delivery_reps.van_trips_tab.s26",
                          __t("delivery_reps.van_trips_tab.s26", "عداد:"),
                        )}{" "}
                        {t.startOdometer}{" "}
                        {t.endOdometer ? `← ${t.endOdometer}` : ""}
                      </div>
                    )}
                  </td>
                  <td
                    style={{
                      padding: "8px 6px",
                      color: "#475569",
                      fontWeight: 600,
                      fontSize: "11.5px",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {t.sourceWarehouseName}
                  </td>
                  <td style={{ padding: "8px 6px", textAlign: "center" }}>
                    <span
                      style={{
                        display: "inline-block",
                        padding: "2px 6px",
                        borderRadius: "10px",
                        fontSize: "10.5px",
                        fontWeight: 700,
                        background: t.status === "open" ? "#dcfce7" : "#f1f5f9",
                        color: t.status === "open" ? "#15803d" : "#475569",
                        border: `1px solid ${t.status === "open" ? "#bbf7d0" : "#e2e8f0"}`,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {t.status === "open"
                        ? __t(
                            "delivery_reps.van_trips_tab.s27",
                            __t(
                              "delivery_reps.van_trips_tab.s27",
                              "نشطة بالشارع",
                            ),
                          )
                        : __t(
                            "delivery_reps.van_trips_tab.s28",
                            __t(
                              "delivery_reps.van_trips_tab.s28",
                              "تمت التصفية",
                            ),
                          )}
                    </span>
                  </td>
                  <td
                    style={{
                      padding: "8px 6px",
                      textAlign: "center",
                      fontWeight: 700,
                      color: "#1e293b",
                      fontSize: "11.5px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t.loadedAmount.toFixed(2)} <CurrencySymbol />
                  </td>
                  <td
                    style={{
                      padding: "8px 6px",
                      textAlign: "center",
                      fontWeight: 800,
                      color: "#0f172a",
                      fontSize: "11.5px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t.salesAmount.toFixed(2)} <CurrencySymbol />
                  </td>
                  <td
                    style={{
                      padding: "8px 6px",
                      textAlign: "center",
                      fontWeight: 800,
                      color: "#15803d",
                      fontSize: "11.5px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t.cashCollected.toFixed(2)} <CurrencySymbol />
                  </td>
                  <td
                    style={{
                      padding: "8px 6px",
                      textAlign: "center",
                      fontFamily: "monospace",
                      fontWeight: 800,
                      fontSize: "11.5px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t.variance === 0 ? (
                      <span style={{ color: "#94a3b8" }}>0.00</span>
                    ) : t.variance < 0 ? (
                      <span style={{ color: "#dc2626" }}>
                        {t.variance.toFixed(2)}
                      </span>
                    ) : (
                      <span style={{ color: "#2563eb" }}>
                        +{t.variance.toFixed(2)}
                      </span>
                    )}
                  </td>
                  <td
                    style={{
                      padding: "8px 6px",
                      fontSize: "10.5px",
                      color: "#64748b",
                      lineHeight: 1.3,
                    }}
                  >
                    <div style={{ whiteSpace: "nowrap" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s29",
                        __t("delivery_reps.van_trips_tab.s29", "بدء:"),
                      )}{" "}
                      {formatVanDateTime(t.openedAt, vanTimezone)}
                    </div>
                    {t.closedAt && (
                      <div style={{ color: "#94a3b8", whiteSpace: "nowrap" }}>
                        {__t(
                          "delivery_reps.van_trips_tab.s30",
                          __t("delivery_reps.van_trips_tab.s30", "إغلاق:"),
                        )}{" "}
                        {formatVanDateTime(t.closedAt, vanTimezone)}
                      </div>
                    )}
                  </td>
                  <td
                    data-testid="van-trip-actions"
                    style={{
                      padding: "8px 6px",
                      textAlign: "center",
                      overflow: "visible",
                    }}
                  >
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "1fr 1fr",
                        gap: "4px",
                        width: "100%",
                        minWidth: "150px",
                      }}
                    >
                      <Button
                        variant="secondary"
                        style={{
                          fontSize: "11px",
                          padding: "3px 4px",
                          whiteSpace: "nowrap",
                          width: "100%",
                        }}
                        onClick={() => setSelectedTripId(t.id)}
                      >
                        {__t("delivery_reps.van_trips_tab.s31", "تفاصيل ↗")}
                      </Button>
                      {t.status !== "settled" ? (
                        <Button
                          variant="primary"
                          style={{
                            fontSize: "11px",
                            padding: "3px 4px",
                            whiteSpace: "nowrap",
                            width: "100%",
                            backgroundColor: "#170e5e",
                            color: "#ffffff",
                          }}
                          onClick={() => setSettlingTripId(t.id)}
                        >
                          تسوية وإغلاق
                        </Button>
                      ) : (
                        <span aria-hidden="true" />
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Trip Details & GPS Locations Dialog */}
      {selectedTripId && (
        <StandardDialog
          open={Boolean(selectedTripId)}
          onClose={() => setSelectedTripId(null)}
          title={`سجل عمليات ومواقع رحلة التوزيع #${selectedTripId}`}
          subtitle={
            tripDetails?.trip
              ? `المندوب: ${tripDetails.trip.repName} • المركبة: ${tripDetails.trip.vehiclePlate || __t("delivery_reps.van_trips_tab.s32", __t("delivery_reps.van_trips_tab.s32", "بدون لوحة"))} • المستودع: ${tripDetails.trip.sourceWarehouseName}`
              : __t(
                  "delivery_reps.van_trips_tab.s33",
                  __t(
                    "delivery_reps.van_trips_tab.s33",
                    "جاري تحميل تفاصيل الرحلة...",
                  ),
                )
          }
          maxWidth="920px"
        >
          {isDetailsLoading || !tripDetails ? (
            <div
              style={{
                padding: "60px",
                textAlign: "center",
                color: "#64748b",
                fontWeight: 700,
              }}
              dir="rtl"
            >
              {__t(
                "delivery_reps.van_trips_tab.s34",
                __t(
                  "delivery_reps.van_trips_tab.s34",
                  "جاري تحميل سجل العمليات والمواقع الجغرافية...",
                ),
              )}
            </div>
          ) : (
            <div
              style={{ display: "flex", flexDirection: "column", gap: "16px" }}
              dir="rtl"
            >
              <VanTripKpiSummary
                trip={tripDetails.trip}
                expensesTotal={
                  adminExpenses.reduce(
                    (s, e) => s + Number(e.amount || 0),
                    0,
                  ) || Number(tripDetails.trip.tripExpenses || 0)
                }
              />

              {tripDetails.sales.length > 0 && (
                <div
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: "10px 14px",
                      background: "#f1f5f9",
                      borderBottom: "1px solid #e2e8f0",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <strong style={{ fontSize: "13px", color: "#0f172a" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s41",
                        __t(
                          "delivery_reps.van_trips_tab.s41",
                          "فواتير المبيعات الميدانية (",
                        ),
                      )}
                      {tripDetails.sales.length}{" "}
                      {__t(
                        "delivery_reps.van_trips_tab.s42",
                        __t("delivery_reps.van_trips_tab.s42", "فاتورة)"),
                      )}
                    </strong>
                    <span style={{ fontSize: "11px", color: "#64748b" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s43",
                        __t(
                          "delivery_reps.van_trips_tab.s43",
                          "موضحاً إحداثيات GPS لموقع البيع والتسليم",
                        ),
                      )}
                    </span>
                  </div>
                  {tripDetails.sales.length === 0 ? (
                    <div
                      style={{
                        padding: "24px",
                        textAlign: "center",
                        color: "#94a3b8",
                        fontSize: "12px",
                      }}
                    >
                      {__t(
                        "delivery_reps.van_trips_tab.s44",
                        __t(
                          "delivery_reps.van_trips_tab.s44",
                          "لم يتم تسجيل فواتير مبيعات ميدانية في هذه الرحلة.",
                        ),
                      )}
                    </div>
                  ) : (
                    <div style={{ overflowX: "auto", width: "100%" }}>
                      <table
                        style={{
                          width: "100%",
                          minWidth: 860,
                          borderCollapse: "collapse",
                          textAlign: "right",
                          fontSize: "12px",
                        }}
                      >
                        <thead>
                          <tr
                            style={{
                              background: "#f8fafc",
                              borderBottom: "1px solid #e2e8f0",
                              color: "#475569",
                            }}
                          >
                            <th
                              style={{ padding: "8px 12px", fontWeight: 700 }}
                            >
                              {__t(
                                "delivery_reps.van_trips_tab.s45",
                                __t(
                                  "delivery_reps.van_trips_tab.s45",
                                  "رقم الفاتورة",
                                ),
                              )}
                            </th>
                            <th
                              style={{ padding: "8px 12px", fontWeight: 700 }}
                            >
                              {__t(
                                "delivery_reps.van_trips_tab.s46",
                                __t(
                                  "delivery_reps.van_trips_tab.s46",
                                  "العميل",
                                ),
                              )}
                            </th>
                            <th
                              style={{
                                padding: "8px 12px",
                                fontWeight: 700,
                                textAlign: "center",
                              }}
                            >
                              {__t(
                                "delivery_reps.van_trips_tab.s47",
                                __t(
                                  "delivery_reps.van_trips_tab.s47",
                                  "طريقة الدفع",
                                ),
                              )}
                            </th>
                            <th
                              style={{
                                padding: "8px 12px",
                                fontWeight: 700,
                                textAlign: "center",
                              }}
                            >
                              {__t(
                                "delivery_reps.van_trips_tab.s48",
                                __t(
                                  "delivery_reps.van_trips_tab.s48",
                                  "القيمة",
                                ),
                              )}
                            </th>
                            <th
                              style={{ padding: "8px 12px", fontWeight: 700 }}
                            >
                              {__t(
                                "delivery_reps.van_trips_tab.s49",
                                __t("delivery_reps.van_trips_tab.s49", "الوقت"),
                              )}
                            </th>
                            <th
                              style={{
                                padding: "8px 12px",
                                fontWeight: 700,
                                textAlign: "center",
                              }}
                            >
                              {__t(
                                "delivery_reps.van_trips_tab.s50",
                                __t(
                                  "delivery_reps.van_trips_tab.s50",
                                  "موقع GPS",
                                ),
                              )}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {tripDetails.sales.map((s) => (
                            <Fragment key={s.id}>
                              <tr
                                style={{
                                  borderBottom: "1px solid #f1f5f9",
                                  cursor: "pointer",
                                }}
                                onClick={() =>
                                  setExpandedSaleId(
                                    expandedSaleId === s.id ? null : s.id,
                                  )
                                }
                              >
                                <td
                                  style={{
                                    padding: "8px 12px",
                                    fontFamily: "monospace",
                                    fontWeight: 700,
                                  }}
                                >
                                  {expandedSaleId === s.id ? "▾ " : "▸ "}
                                  {s.docNo}
                                </td>
                                <td
                                  style={{
                                    padding: "8px 12px",
                                    fontWeight: 600,
                                  }}
                                >
                                  <div>{s.customerName}</div>
                                  {s.isCreditOverridden && (
                                    <span
                                      style={{
                                        fontSize: "9.5px",
                                        backgroundColor: "#fff7ed",
                                        color: "#c2410c",
                                        border: "1px solid #fed7aa",
                                        padding: "1px 5px",
                                        borderRadius: "4px",
                                        fontWeight: 800,
                                        display: "inline-block",
                                        marginTop: "2px",
                                      }}
                                    >
                                      {__t(
                                        "delivery_reps.van_trips_tab.s51",
                                        __t(
                                          "delivery_reps.van_trips_tab.s51",
                                          "اعتماد استثنائي بالـ PIN:",
                                        ),
                                      )}{" "}
                                      {s.creditOverrideReason ||
                                        __t(
                                          "delivery_reps.van_trips_tab.s52",
                                          __t(
                                            "delivery_reps.van_trips_tab.s52",
                                            "موافقة المشرف",
                                          ),
                                        )}
                                    </span>
                                  )}
                                </td>
                                <td
                                  style={{
                                    padding: "8px 12px",
                                    textAlign: "center",
                                  }}
                                >
                                  <span
                                    style={{
                                      fontSize: "10.5px",
                                      padding: "1px 6px",
                                      borderRadius: "4px",
                                      background:
                                        s.paymentMethod === "cash"
                                          ? "#dcfce7"
                                          : "#eff6ff",
                                      color:
                                        s.paymentMethod === "cash"
                                          ? "#15803d"
                                          : "#1d4ed8",
                                      fontWeight: 700,
                                    }}
                                  >
                                    {s.paymentMethod === "cash"
                                      ? __t(
                                          "delivery_reps.van_trips_tab.s53",
                                          __t(
                                            "delivery_reps.van_trips_tab.s53",
                                            "نقدي",
                                          ),
                                        )
                                      : s.paymentMethod === "instapay"
                                        ? "إنستاباي"
                                        : s.paymentMethod === "vodafone_cash"
                                          ? "فودافون كاش"
                                          : s.paymentMethod === "card"
                                            ? "بطاقة"
                                            : s.paymentMethod === "split"
                                              ? "مجزأ"
                                              : __t(
                                                  "delivery_reps.van_trips_tab.s54",
                                                  __t(
                                                    "delivery_reps.van_trips_tab.s54",
                                                    "آجل",
                                                  ),
                                                )}
                                  </span>
                                </td>
                                <td
                                  style={{
                                    padding: "8px 12px",
                                    textAlign: "center",
                                    fontWeight: 800,
                                  }}
                                >
                                  {s.total.toFixed(2)} <CurrencySymbol />
                                </td>
                                <td
                                  style={{
                                    padding: "8px 12px",
                                    fontSize: "11px",
                                    color: "#64748b",
                                  }}
                                >
                                  {formatVanTime(s.createdAt, vanTimezone)}
                                  {s.receivedAt && (
                                    <div
                                      style={{
                                        fontSize: "10px",
                                        color: "#b45309",
                                        fontWeight: 700,
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      وصلت السيرفر:{" "}
                                      {formatVanDateTime(
                                        s.receivedAt,
                                        vanTimezone,
                                      )}
                                    </div>
                                  )}
                                </td>
                                <td
                                  style={{
                                    padding: "8px 12px",
                                    textAlign: "center",
                                  }}
                                >
                                  {s.deliveryGpsLat && s.deliveryGpsLng ? (
                                    <div
                                      style={{
                                        display: "inline-flex",
                                        flexDirection: "column",
                                        gap: "3px",
                                        alignItems: "center",
                                      }}
                                    >
                                      <button
                                        type="button"
                                        onClick={() =>
                                          openGoogleMaps(
                                            s.deliveryGpsLat!,
                                            s.deliveryGpsLng!,
                                          )
                                        }
                                        style={{
                                          background: "#eff6ff",
                                          color: "#1d4ed8",
                                          border: "1px solid #bfdbfe",
                                          borderRadius: "6px",
                                          padding: "3px 8px",
                                          fontSize: "11px",
                                          fontWeight: 700,
                                          cursor: "pointer",
                                        }}
                                      >
                                        {__t(
                                          "delivery_reps.van_trips_tab.s55",
                                          __t(
                                            "delivery_reps.van_trips_tab.s55",
                                            "خريطة الموقع (",
                                          ),
                                        )}
                                        {s.deliveryGpsLat.toFixed(4)},{" "}
                                        {s.deliveryGpsLng.toFixed(4)}) ↗
                                      </button>
                                      {s.geofenceStatus === "within_range" ? (
                                        <span
                                          style={{
                                            fontSize: "10px",
                                            fontWeight: 700,
                                            color: "#15803d",
                                            backgroundColor: "#dcfce7",
                                            padding: "1px 6px",
                                            borderRadius: "4px",
                                            border: "1px solid #bbf7d0",
                                          }}
                                        >
                                          {__t(
                                            "delivery_reps.van_trips_tab.s56",
                                            __t(
                                              "delivery_reps.van_trips_tab.s56",
                                              "ضمن النطاق (",
                                            ),
                                          )}
                                          {s.distanceMeters}
                                          {__t(
                                            "delivery_reps.van_trips_tab.s57",
                                            __t(
                                              "delivery_reps.van_trips_tab.s57",
                                              "م)",
                                            ),
                                          )}
                                        </span>
                                      ) : s.geofenceStatus ===
                                        "out_of_range" ? (
                                        <span
                                          style={{
                                            fontSize: "10px",
                                            fontWeight: 700,
                                            color: "#b91c1c",
                                            backgroundColor: "#fee2e2",
                                            padding: "1px 6px",
                                            borderRadius: "4px",
                                            border: "1px solid #fecaca",
                                          }}
                                        >
                                          {__t(
                                            "delivery_reps.van_trips_tab.s58",
                                            __t(
                                              "delivery_reps.van_trips_tab.s58",
                                              "خارج النطاق (",
                                            ),
                                          )}
                                          {s.distanceMeters}
                                          {__t(
                                            "delivery_reps.van_trips_tab.s59",
                                            __t(
                                              "delivery_reps.van_trips_tab.s59",
                                              "م)",
                                            ),
                                          )}
                                        </span>
                                      ) : null}
                                    </div>
                                  ) : (
                                    <span
                                      style={{
                                        fontSize: "11px",
                                        color: "#94a3b8",
                                      }}
                                    >
                                      {__t(
                                        "delivery_reps.van_trips_tab.s60",
                                        __t(
                                          "delivery_reps.van_trips_tab.s60",
                                          "بدون GPS",
                                        ),
                                      )}
                                    </span>
                                  )}
                                </td>
                              </tr>
                              {expandedSaleId === s.id && (
                                <tr style={{ background: "#f8fafc" }}>
                                  <td
                                    colSpan={6}
                                    style={{ padding: "8px 16px" }}
                                  >
                                    {(s.items || []).length === 0
                                      ? "لا توجد أصناف مسجلة"
                                      : (s.items || []).map((item, idx) => (
                                          <div
                                            key={idx}
                                            style={{
                                              display: "flex",
                                              justifyContent: "space-between",
                                              padding: "4px 0",
                                              borderBottom:
                                                "1px dashed #e2e8f0",
                                              fontSize: "12px",
                                            }}
                                          >
                                            <span style={{ fontWeight: 700 }}>
                                              {item.name}
                                            </span>
                                            <span>
                                              {item.qty} ×{" "}
                                              {item.unitPrice.toFixed(2)} ={" "}
                                              <strong>
                                                {item.lineTotal.toFixed(2)}
                                              </strong>
                                            </span>
                                          </div>
                                        ))}
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
              <VanTripVisitsSection
                visits={tripDetails.visits || []}
                vanTimezone={vanTimezone}
              />

              {tripDetails.collections.length > 0 && (
                <div
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: "10px 14px",
                      background: "#f1f5f9",
                      borderBottom: "1px solid #e2e8f0",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <strong style={{ fontSize: "13px", color: "#0f172a" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s61",
                        __t(
                          "delivery_reps.van_trips_tab.s61",
                          "سندات التحصيل النقدية (",
                        ),
                      )}
                      {tripDetails.collections.length}{" "}
                      {__t(
                        "delivery_reps.van_trips_tab.s62",
                        __t("delivery_reps.van_trips_tab.s62", "سند)"),
                      )}
                    </strong>
                    <span style={{ fontSize: "11px", color: "#64748b" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s63",
                        __t(
                          "delivery_reps.van_trips_tab.s63",
                          "موضحاً إحداثيات GPS والنطاق الجغرافي لموقع الاستلام",
                        ),
                      )}
                    </span>
                  </div>
                  {tripDetails.collections.length === 0 ? (
                    <div
                      style={{
                        padding: "24px",
                        textAlign: "center",
                        color: "#94a3b8",
                        fontSize: "12px",
                      }}
                    >
                      {__t(
                        "delivery_reps.van_trips_tab.s64",
                        __t(
                          "delivery_reps.van_trips_tab.s64",
                          "لم يتم تسجيل سندات تحصيل نقدية في هذه الرحلة.",
                        ),
                      )}
                    </div>
                  ) : (
                    <table
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        textAlign: "right",
                        fontSize: "12px",
                      }}
                    >
                      <thead>
                        <tr
                          style={{
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                            color: "#475569",
                          }}
                        >
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s65",
                              __t("delivery_reps.van_trips_tab.s65", "# السند"),
                            )}
                          </th>
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s66",
                              __t("delivery_reps.van_trips_tab.s66", "العميل"),
                            )}
                          </th>
                          <th
                            style={{
                              padding: "8px 12px",
                              fontWeight: 700,
                              textAlign: "center",
                            }}
                          >
                            {__t(
                              "delivery_reps.van_trips_tab.s67",
                              __t(
                                "delivery_reps.van_trips_tab.s67",
                                "المبلغ المحصل",
                              ),
                            )}
                          </th>
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s68",
                              __t(
                                "delivery_reps.van_trips_tab.s68",
                                "الوقت والبيان",
                              ),
                            )}
                          </th>
                          <th
                            style={{
                              padding: "8px 12px",
                              fontWeight: 700,
                              textAlign: "center",
                            }}
                          >
                            {__t(
                              "delivery_reps.van_trips_tab.s69",
                              __t(
                                "delivery_reps.van_trips_tab.s69",
                                "موقع GPS والنطاق",
                              ),
                            )}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {tripDetails.collections.map((c) => (
                          <tr
                            key={c.id}
                            style={{ borderBottom: "1px solid #f1f5f9" }}
                          >
                            <td
                              style={{
                                padding: "8px 12px",
                                fontFamily: "monospace",
                                fontWeight: 700,
                              }}
                            >
                              #{c.id}
                            </td>
                            <td
                              style={{ padding: "8px 12px", fontWeight: 600 }}
                            >
                              {c.customerName}
                            </td>
                            <td
                              style={{
                                padding: "8px 12px",
                                textAlign: "center",
                                fontWeight: 800,
                                color: "#15803d",
                              }}
                            >
                              {c.amount.toFixed(2)} <CurrencySymbol />
                            </td>
                            <td
                              style={{
                                padding: "8px 12px",
                                fontSize: "11px",
                                color: "#64748b",
                              }}
                            >
                              <div>
                                {formatVanTime(c.createdAt, vanTimezone)}
                              </div>
                              {stripInternalTxTag(c.note) && (
                                <div style={{ color: "#475569" }}>
                                  {stripInternalTxTag(c.note)}
                                </div>
                              )}
                            </td>
                            <td
                              style={{
                                padding: "8px 12px",
                                textAlign: "center",
                              }}
                            >
                              {c.gpsLat && c.gpsLng ? (
                                <div
                                  style={{
                                    display: "inline-flex",
                                    flexDirection: "column",
                                    gap: "3px",
                                    alignItems: "center",
                                  }}
                                >
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openGoogleMaps(c.gpsLat!, c.gpsLng!)
                                    }
                                    style={{
                                      background: "#f0fdf4",
                                      color: "#15803d",
                                      border: "1px solid #bbf7d0",
                                      borderRadius: "6px",
                                      padding: "3px 8px",
                                      fontSize: "11px",
                                      fontWeight: 700,
                                      cursor: "pointer",
                                    }}
                                  >
                                    {__t(
                                      "delivery_reps.van_trips_tab.s70",
                                      __t(
                                        "delivery_reps.van_trips_tab.s70",
                                        "خريطة التحصيل (",
                                      ),
                                    )}
                                    {c.gpsLat.toFixed(4)}, {c.gpsLng.toFixed(4)}
                                    ) ↗
                                  </button>
                                  {c.geofenceStatus === "within_range" ? (
                                    <span
                                      style={{
                                        fontSize: "10px",
                                        fontWeight: 700,
                                        color: "#15803d",
                                        backgroundColor: "#dcfce7",
                                        padding: "1px 6px",
                                        borderRadius: "4px",
                                        border: "1px solid #bbf7d0",
                                      }}
                                    >
                                      {__t(
                                        "delivery_reps.van_trips_tab.s71",
                                        __t(
                                          "delivery_reps.van_trips_tab.s71",
                                          "ضمن النطاق (",
                                        ),
                                      )}
                                      {c.distanceMeters}
                                      {__t(
                                        "delivery_reps.van_trips_tab.s72",
                                        __t(
                                          "delivery_reps.van_trips_tab.s72",
                                          "م)",
                                        ),
                                      )}
                                    </span>
                                  ) : c.geofenceStatus === "out_of_range" ? (
                                    <span
                                      style={{
                                        fontSize: "10px",
                                        fontWeight: 700,
                                        color: "#b91c1c",
                                        backgroundColor: "#fee2e2",
                                        padding: "1px 6px",
                                        borderRadius: "4px",
                                        border: "1px solid #fecaca",
                                      }}
                                    >
                                      {__t(
                                        "delivery_reps.van_trips_tab.s73",
                                        __t(
                                          "delivery_reps.van_trips_tab.s73",
                                          "خارج النطاق (",
                                        ),
                                      )}
                                      {c.distanceMeters}
                                      {__t(
                                        "delivery_reps.van_trips_tab.s74",
                                        __t(
                                          "delivery_reps.van_trips_tab.s74",
                                          "م)",
                                        ),
                                      )}
                                    </span>
                                  ) : null}
                                </div>
                              ) : (
                                <span
                                  style={{ fontSize: "11px", color: "#94a3b8" }}
                                >
                                  {__t(
                                    "delivery_reps.van_trips_tab.s75",
                                    __t(
                                      "delivery_reps.van_trips_tab.s75",
                                      "بدون GPS",
                                    ),
                                  )}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {tripDetails.vanStock.length > 0 && (
                <div
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: "10px 14px",
                      background: "#f1f5f9",
                      borderBottom: "1px solid #e2e8f0",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <strong style={{ fontSize: "13px", color: "#0f172a" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s76",
                        __t(
                          "delivery_reps.van_trips_tab.s76",
                          "مخزون السيارة الحالي (",
                        ),
                      )}
                      {tripDetails.vanStock.length}{" "}
                      {__t(
                        "delivery_reps.van_trips_tab.s77",
                        __t(
                          "delivery_reps.van_trips_tab.s77",
                          "أصناف متبقية بالسيارة)",
                        ),
                      )}
                    </strong>
                  </div>
                  {tripDetails.vanStock.length === 0 ? (
                    <div
                      style={{
                        padding: "24px",
                        textAlign: "center",
                        color: "#94a3b8",
                        fontSize: "12px",
                      }}
                    >
                      {__t(
                        "delivery_reps.van_trips_tab.s78",
                        __t(
                          "delivery_reps.van_trips_tab.s78",
                          "لا توجد أصناف متبقية داخل مستودع السيارة المتنقل.",
                        ),
                      )}
                    </div>
                  ) : (
                    <table
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        textAlign: "right",
                        fontSize: "12px",
                      }}
                    >
                      <thead>
                        <tr
                          style={{
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                            color: "#475569",
                          }}
                        >
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s79",
                              __t(
                                "delivery_reps.van_trips_tab.s79",
                                "الصنف والباركود",
                              ),
                            )}
                          </th>
                          <th
                            style={{
                              padding: "8px 12px",
                              fontWeight: 700,
                              textAlign: "center",
                            }}
                          >
                            {__t(
                              "delivery_reps.van_trips_tab.s80",
                              __t(
                                "delivery_reps.van_trips_tab.s80",
                                "سعر البيع",
                              ),
                            )}
                          </th>
                          <th
                            style={{
                              padding: "8px 12px",
                              fontWeight: 700,
                              textAlign: "center",
                            }}
                          >
                            {__t(
                              "delivery_reps.van_trips_tab.s81",
                              __t(
                                "delivery_reps.van_trips_tab.s81",
                                "الكمية المتبقية بالسيارة",
                              ),
                            )}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {tripDetails.vanStock.map((v) => (
                          <tr
                            key={v.productId}
                            style={{ borderBottom: "1px solid #f1f5f9" }}
                          >
                            <td
                              style={{
                                padding: "8px 12px",
                                fontWeight: 700,
                                color: "#0f172a",
                              }}
                            >
                              {v.productName}
                              {v.barcode && (
                                <span
                                  style={{
                                    fontSize: "10.5px",
                                    color: "#64748b",
                                    marginRight: "6px",
                                  }}
                                >
                                  ({v.barcode})
                                </span>
                              )}
                            </td>
                            <td
                              style={{
                                padding: "8px 12px",
                                textAlign: "center",
                              }}
                            >
                              {v.retailPrice.toFixed(2)} <CurrencySymbol />
                            </td>
                            <td
                              style={{
                                padding: "8px 12px",
                                textAlign: "center",
                                fontWeight: 800,
                                color: "#1e293b",
                              }}
                            >
                              {v.qty}{" "}
                              {__t(
                                "delivery_reps.van_trips_tab.s82",
                                __t("delivery_reps.van_trips_tab.s82", "قطعة"),
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {adminExpenses.length > 0 && (
                <div
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: "10px 14px",
                      background: "#f1f5f9",
                      borderBottom: "1px solid #e2e8f0",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <strong style={{ fontSize: "13px", color: "#0f172a" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s83",
                        __t(
                          "delivery_reps.van_trips_tab.s83",
                          "مصروفات الرحلة الميدانية (",
                        ),
                      )}
                      {adminExpenses.length}{" "}
                      {__t(
                        "delivery_reps.van_trips_tab.s84",
                        __t("delivery_reps.van_trips_tab.s84", "مصروف)"),
                      )}
                    </strong>
                    <span
                      style={{
                        fontSize: "11px",
                        color: "#b91c1c",
                        fontWeight: 700,
                      }}
                    >
                      {__t(
                        "delivery_reps.van_trips_tab.s85",
                        __t(
                          "delivery_reps.van_trips_tab.s85",
                          "إجمالي المصروفات:",
                        ),
                      )}{" "}
                      {adminExpenses
                        .reduce((s, e) => s + Number(e.amount || 0), 0)
                        .toFixed(2)}{" "}
                      <CurrencySymbol />
                    </span>
                  </div>
                  {adminExpenses.length === 0 ? (
                    <div
                      style={{
                        padding: "24px",
                        textAlign: "center",
                        color: "#94a3b8",
                        fontSize: "12px",
                      }}
                    >
                      {__t(
                        "delivery_reps.van_trips_tab.s86",
                        __t(
                          "delivery_reps.van_trips_tab.s86",
                          "لم يتم تسجيل أي مصروفات تشغيلية في هذه الرحلة.",
                        ),
                      )}
                    </div>
                  ) : (
                    <table
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        textAlign: "right",
                        fontSize: "12px",
                      }}
                    >
                      <thead>
                        <tr
                          style={{
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                            color: "#475569",
                          }}
                        >
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s87",
                              __t(
                                "delivery_reps.van_trips_tab.s87",
                                "نوع المصروف",
                              ),
                            )}
                          </th>
                          <th
                            style={{
                              padding: "8px 12px",
                              fontWeight: 700,
                              textAlign: "center",
                            }}
                          >
                            {__t(
                              "delivery_reps.van_trips_tab.s88",
                              __t("delivery_reps.van_trips_tab.s88", "المبلغ"),
                            )}
                          </th>
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s89",
                              __t(
                                "delivery_reps.van_trips_tab.s89",
                                "البيان والتفاصيل",
                              ),
                            )}
                          </th>
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s90",
                              __t("delivery_reps.van_trips_tab.s90", "الوقت"),
                            )}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {adminExpenses.map((e) => (
                          <tr
                            key={e.id}
                            style={{ borderBottom: "1px solid #f1f5f9" }}
                          >
                            <td
                              style={{
                                padding: "8px 12px",
                                fontWeight: 700,
                                color: "#0f172a",
                              }}
                            >
                              {e.expenseType === "fuel"
                                ? __t(
                                    "delivery_reps.van_trips_tab.s91",
                                    __t(
                                      "delivery_reps.van_trips_tab.s91",
                                      "وقود وبنزين",
                                    ),
                                  )
                                : e.expenseType === "toll"
                                  ? __t(
                                      "delivery_reps.van_trips_tab.s92",
                                      __t(
                                        "delivery_reps.van_trips_tab.s92",
                                        "كارتات وبوابات",
                                      ),
                                    )
                                  : e.expenseType === "maintenance"
                                    ? __t(
                                        "delivery_reps.van_trips_tab.s93",
                                        __t(
                                          "delivery_reps.van_trips_tab.s93",
                                          "صيانة وإصلاح طارئ",
                                        ),
                                      )
                                    : e.expenseType === "food_allowance"
                                      ? __t(
                                          "delivery_reps.van_trips_tab.s94",
                                          __t(
                                            "delivery_reps.van_trips_tab.s94",
                                            "بدل وجبة وإكراميات",
                                          ),
                                        )
                                      : __t(
                                          "delivery_reps.van_trips_tab.s95",
                                          __t(
                                            "delivery_reps.van_trips_tab.s95",
                                            "مصروفات نثرية أخرى",
                                          ),
                                        )}
                            </td>
                            <td
                              style={{
                                padding: "8px 12px",
                                textAlign: "center",
                                fontWeight: 800,
                                color: "#b91c1c",
                              }}
                            >
                              {Number(e.amount).toFixed(2)} <CurrencySymbol />
                            </td>
                            <td
                              style={{ padding: "8px 12px", color: "#475569" }}
                            >
                              {(e as any).notes ||
                                (e as any).description ||
                                "—"}
                            </td>
                            <td
                              style={{
                                padding: "8px 12px",
                                fontSize: "11px",
                                color: "#64748b",
                              }}
                            >
                              {formatVanTime(e.createdAt, vanTimezone)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
              {/* Section 5: Returnable Packaging & Empties Ledger */}

              {adminPackaging.length > 0 && (
                <div
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: "10px 14px",
                      background: "#f1f5f9",
                      borderBottom: "1px solid #e2e8f0",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <strong style={{ fontSize: "13px", color: "#0f172a" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s96",
                        __t(
                          "delivery_reps.van_trips_tab.s96",
                          "ذمة الفوارغ والصناديق والبالتات (",
                        ),
                      )}
                      {adminPackaging.length}{" "}
                      {__t(
                        "delivery_reps.van_trips_tab.s97",
                        __t("delivery_reps.van_trips_tab.s97", "حركة)"),
                      )}
                    </strong>
                    <span style={{ fontSize: "11px", color: "#64748b" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s98",
                        __t(
                          "delivery_reps.van_trips_tab.s98",
                          "متابعة الأقفاص البلاستيكية والأسطوانات المسلمة والمستردة",
                        ),
                      )}
                    </span>
                  </div>
                  {adminPackaging.length === 0 ? (
                    <div
                      style={{
                        padding: "24px",
                        textAlign: "center",
                        color: "#94a3b8",
                        fontSize: "12px",
                      }}
                    >
                      {__t(
                        "delivery_reps.van_trips_tab.s99",
                        __t(
                          "delivery_reps.van_trips_tab.s99",
                          "لا توجد حركات تسليم أو استلام فوارغ مسجلة في هذه الرحلة.",
                        ),
                      )}
                    </div>
                  ) : (
                    <table
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        textAlign: "right",
                        fontSize: "12px",
                      }}
                    >
                      <thead>
                        <tr
                          style={{
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                            color: "#475569",
                          }}
                        >
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s100",
                              __t(
                                "delivery_reps.van_trips_tab.s100",
                                "نوع الفارغ",
                              ),
                            )}
                          </th>
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s101",
                              __t(
                                "delivery_reps.van_trips_tab.s101",
                                "العميل / المحل",
                              ),
                            )}
                          </th>
                          <th
                            style={{
                              padding: "8px 12px",
                              fontWeight: 700,
                              textAlign: "center",
                            }}
                          >
                            {__t(
                              "delivery_reps.van_trips_tab.s102",
                              __t(
                                "delivery_reps.van_trips_tab.s102",
                                "المسلم (صادر)",
                              ),
                            )}
                          </th>
                          <th
                            style={{
                              padding: "8px 12px",
                              fontWeight: 700,
                              textAlign: "center",
                            }}
                          >
                            {__t(
                              "delivery_reps.van_trips_tab.s103",
                              __t(
                                "delivery_reps.van_trips_tab.s103",
                                "المستلم (وارد)",
                              ),
                            )}
                          </th>
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>
                            {__t(
                              "delivery_reps.van_trips_tab.s104",
                              __t(
                                "delivery_reps.van_trips_tab.s104",
                                "ملاحظات والوقت",
                              ),
                            )}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {adminPackaging.map((p: any) => {
                          const pType = p.packageType || p.packagingType;
                          const delivered = p.deliveredQty ?? p.qtyOut ?? 0;
                          const returned = p.returnedQty ?? p.qtyIn ?? 0;
                          return (
                            <tr
                              key={p.id}
                              style={{ borderBottom: "1px solid #f1f5f9" }}
                            >
                              <td
                                style={{
                                  padding: "8px 12px",
                                  fontWeight: 700,
                                  color: "#0f172a",
                                }}
                              >
                                {pType === "crate_plastic" ||
                                pType === "plastic_crate"
                                  ? __t(
                                      "delivery_reps.van_trips_tab.s105",
                                      __t(
                                        "delivery_reps.van_trips_tab.s105",
                                        "صناديق بلاستيك",
                                      ),
                                    )
                                  : pType === "wooden_pallet" ||
                                      pType === "pallet" ||
                                      pType === "box_wooden"
                                    ? __t(
                                        "delivery_reps.van_trips_tab.s106",
                                        __t(
                                          "delivery_reps.van_trips_tab.s106",
                                          "طبالي خشبية (بالتات)",
                                        ),
                                      )
                                    : pType === "cylinder_gas" ||
                                        pType === "gas_cylinder"
                                      ? __t(
                                          "delivery_reps.van_trips_tab.s107",
                                          __t(
                                            "delivery_reps.van_trips_tab.s107",
                                            "أسطوانات غاز",
                                          ),
                                        )
                                      : __t(
                                          "delivery_reps.van_trips_tab.s108",
                                          __t(
                                            "delivery_reps.van_trips_tab.s108",
                                            "فوارغ أخرى",
                                          ),
                                        )}
                              </td>
                              <td
                                style={{
                                  padding: "8px 12px",
                                  fontWeight: 600,
                                  color: "#1e293b",
                                }}
                              >
                                {p.customerName ||
                                  __t(
                                    "delivery_reps.van_trips_tab.s109",
                                    __t(
                                      "delivery_reps.van_trips_tab.s109",
                                      "حركة عامة",
                                    ),
                                  )}
                              </td>
                              <td
                                style={{
                                  padding: "8px 12px",
                                  textAlign: "center",
                                  fontWeight: 800,
                                  color: delivered > 0 ? "#c2410c" : "#94a3b8",
                                }}
                              >
                                {delivered}
                              </td>
                              <td
                                style={{
                                  padding: "8px 12px",
                                  textAlign: "center",
                                  fontWeight: 800,
                                  color: returned > 0 ? "#15803d" : "#94a3b8",
                                }}
                              >
                                {returned}
                              </td>
                              <td
                                style={{
                                  padding: "8px 12px",
                                  fontSize: "11px",
                                  color: "#64748b",
                                }}
                              >
                                <span>
                                  {formatVanTime(p.createdAt, vanTimezone)}
                                </span>
                                {p.notes && (
                                  <span style={{ marginRight: "6px" }}>
                                    • {p.notes}
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
              {/* Section 6: Chronological Visual Journey / Route Trail */}

              {chronologicalTrail.length > 0 && (
                <div
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: "10px 14px",
                      background: "#f1f5f9",
                      borderBottom: "1px solid #e2e8f0",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <strong style={{ fontSize: "13px", color: "#0f172a" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s110",
                        __t(
                          "delivery_reps.van_trips_tab.s110",
                          "مسار الرحلة الزمني الميداني (",
                        ),
                      )}
                      {chronologicalTrail.length}{" "}
                      {__t(
                        "delivery_reps.van_trips_tab.s111",
                        __t("delivery_reps.van_trips_tab.s111", "محطة وحركة)"),
                      )}
                    </strong>
                    <span style={{ fontSize: "11px", color: "#64748b" }}>
                      {__t(
                        "delivery_reps.van_trips_tab.s112",
                        __t(
                          "delivery_reps.van_trips_tab.s112",
                          "تسلسل زمني دقيق لكافة تحركات وفواتير وتحصيلات ومصروفات الفان",
                        ),
                      )}
                    </span>
                  </div>
                  {chronologicalTrail.length === 0 ? (
                    <div
                      style={{
                        padding: "24px",
                        textAlign: "center",
                        color: "#94a3b8",
                        fontSize: "12px",
                      }}
                    >
                      {__t(
                        "delivery_reps.van_trips_tab.s113",
                        __t(
                          "delivery_reps.van_trips_tab.s113",
                          "لم تبدأ حركات هذه الرحلة بعد.",
                        ),
                      )}
                    </div>
                  ) : (
                    <div
                      style={{
                        padding: "14px 16px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "10px",
                      }}
                    >
                      {chronologicalTrail.map((ev, idx) => (
                        <div
                          key={ev.id}
                          style={{
                            display: "flex",
                            alignItems: "flex-start",
                            gap: "12px",
                            position: "relative",
                          }}
                        >
                          {/* Timeline Step Dot & Line */}
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              alignItems: "center",
                              width: "28px",
                              flexShrink: 0,
                            }}
                          >
                            <div
                              style={{
                                width: "24px",
                                height: "24px",
                                borderRadius: "50%",
                                backgroundColor: ev.badgeBg,
                                border: `2px solid ${ev.badgeColor}`,
                                color: ev.badgeColor,
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                fontSize: "11px",
                                fontWeight: 800,
                              }}
                            >
                              {idx + 1}
                            </div>
                            {idx < chronologicalTrail.length - 1 && (
                              <div
                                style={{
                                  width: "2px",
                                  height: "28px",
                                  backgroundColor: "#e2e8f0",
                                  marginTop: "4px",
                                }}
                              />
                            )}
                          </div>

                          {/* Event Content */}
                          <div
                            style={{
                              flex: 1,
                              backgroundColor: "#f8fafc",
                              borderRadius: "8px",
                              border: "1px solid #e2e8f0",
                              padding: "8px 12px",
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              flexWrap: "wrap",
                              gap: "8px",
                            }}
                          >
                            <div>
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: "8px",
                                }}
                              >
                                <span
                                  style={{
                                    fontSize: "12px",
                                    fontWeight: 800,
                                    color: "#0f172a",
                                  }}
                                >
                                  {ev.title}
                                </span>
                                <span
                                  style={{
                                    fontSize: "10px",
                                    backgroundColor: ev.badgeBg,
                                    color: ev.badgeColor,
                                    padding: "1px 6px",
                                    borderRadius: "4px",
                                    fontWeight: 800,
                                  }}
                                >
                                  {ev.badge}
                                </span>
                              </div>
                              <div
                                style={{
                                  fontSize: "11px",
                                  color: "#64748b",
                                  marginTop: "2px",
                                }}
                              >
                                {ev.subtitle}
                              </div>
                            </div>

                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: "10px",
                              }}
                            >
                              {ev.amount != null && (
                                <strong
                                  style={{
                                    fontSize: "13px",
                                    color:
                                      ev.amount > 0 ? "#15803d" : "#b91c1c",
                                  }}
                                >
                                  {ev.amount > 0
                                    ? `+${ev.amount.toFixed(2)}`
                                    : ev.amount.toFixed(2)}{" "}
                                  <CurrencySymbol />
                                </strong>
                              )}
                              <span
                                style={{ fontSize: "11px", color: "#94a3b8" }}
                              >
                                {formatVanTime(ev.time, vanTimezone)}
                              </span>
                              {ev.gpsLat && ev.gpsLng && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openGoogleMaps(ev.gpsLat!, ev.gpsLng!)
                                  }
                                  style={{
                                    background: "#eff6ff",
                                    color: "#1d4ed8",
                                    border: "1px solid #bfdbfe",
                                    borderRadius: "6px",
                                    padding: "2px 6px",
                                    fontSize: "10.5px",
                                    fontWeight: 700,
                                    cursor: "pointer",
                                  }}
                                >
                                  GPS ↗
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                  gap: "8px",
                  marginTop: "8px",
                }}
              >
                {tripDetails.trip.status !== "settled" && (
                  <Button
                    variant="primary"
                    style={{ backgroundColor: "#170e5e", color: "#ffffff" }}
                    onClick={() => {
                      const targetId = tripDetails.trip.id;
                      setSelectedTripId(null);
                      setSettlingTripId(targetId);
                    }}
                  >
                    تسوية وإغلاق الرحلة
                  </Button>
                )}
                <Button
                  variant="secondary"
                  onClick={() => setSelectedTripId(null)}
                >
                  {__t(
                    "delivery_reps.van_trips_tab.s114",
                    __t("delivery_reps.van_trips_tab.s114", "إغلاق"),
                  )}
                </Button>
              </div>
            </div>
          )}
        </StandardDialog>
      )}
      <AdminSettleTripModal
        tripId={settlingTripId}
        onClose={() => setSettlingTripId(null)}
        onSettled={() => {
          void refetchTrips();
        }}
      />
    </div>
  );
}
