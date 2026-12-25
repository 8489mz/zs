import React from "react";
import { CurrencySymbol } from "@/shared/ui/currency-symbol";
import { formatVanTime, formatVisitDurationAr } from "../utils/van-clock";
import { formatGpsMissingReasonAr } from "../utils/van-gps-cache";
import type { TripAdminDetails } from "../api/van-sales/van-sales-types-c";

type TripVisit = NonNullable<TripAdminDetails["visits"]>[number];

/**
 * Store visits inside the supervisor trip detail — visible while
 * the trip is still OPEN (expand mid-day, no need to close it).
 * Tenant-zone times + real duration with seconds; GPS state is
 * explicit (rep GPS recorded / shop still learning / no GPS).
 */
export const VanTripVisitsSection: React.FC<{
  visits: TripVisit[];
  vanTimezone?: string;
}> = ({ visits, vanTimezone }) => visits.length === 0 ? null : (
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
        زيارات المحلات ({visits.length} زيارة)
      </strong>
      <span style={{ fontSize: "11px", color: "#64748b" }}>
        وقت الوصول والمدة بتوقيت الشركة
      </span>
    </div>
    {visits.length === 0 ? (
      <div
        style={{
          padding: "24px",
          textAlign: "center",
          color: "#94a3b8",
          fontSize: "12px",
        }}
      >
        لا توجد زيارات مسجلة على هذه الرحلة بعد
      </div>
    ) : (
      <div style={{ display: "flex", flexDirection: "column" }}>
        {visits.map((v) => (
          <div
            key={v.id}
            style={{
              padding: "10px 14px",
              borderBottom: "1px solid #f1f5f9",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "10px",
              flexWrap: "wrap",
              fontSize: "12px",
            }}
          >
            <div>
              <strong style={{ color: "#0f172a" }}>
                {v.customerName || `عميل #${v.customerId}`}
              </strong>
              <div
                style={{ color: "#64748b", fontSize: "11px", marginTop: "2px" }}
              >
                وصول {formatVanTime(v.checkInAt, vanTimezone)}
                {v.checkOutAt
                  ? ` — مغادرة ${formatVanTime(v.checkOutAt, vanTimezone)}`
                  : " — لسه عند المحل"}
                {" • "}المدة{" "}
                {formatVisitDurationAr(v.dwellTimeSeconds, v.dwellKnown !== false, v.isStillOpen)}
              </div>
              <div style={{ fontSize: "11px", marginTop: "2px" }}>
                {v.gpsReason === "rep_gps_missing" ? (
                  <span style={{ color: "#b91c1c", fontWeight: 700 }}>
                    بدون GPS من التليفون
                    {v.gpsMissingReason ? ` (${formatGpsMissingReasonAr(v.gpsMissingReason)})` : ""}
                  </span>
                ) : v.gpsReason === "shop_unmapped" ? (
                  <span style={{ color: "#92400e", fontWeight: 700 }}>
                    GPS المندوب مسجل — موقع المحل لسه بيتعلم
                  </span>
                ) : (
                  <span style={{ color: "#15803d", fontWeight: 700 }}>
                    داخل النطاق
                    {v.geofenceDistanceMeters != null
                      ? ` (${Math.round(v.geofenceDistanceMeters)}م)`
                      : ""}
                  </span>
                )}
                {v.checkInLat != null && v.checkInLng != null && (
                  <a
                    href={`https://www.google.com/maps?q=${v.checkInLat},${v.checkInLng}`}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      color: "#2563eb",
                      textDecoration: "none",
                      marginInlineStart: "8px",
                      direction: "ltr",
                      display: "inline-block",
                    }}
                  >
                    {Number(v.checkInLat).toFixed(5)},{" "}
                    {Number(v.checkInLng).toFixed(5)}
                  </a>
                )}
              </div>
            </div>
            <div style={{ textAlign: "end" }}>
              {v.hasSale ? (
                <span style={{ color: "#15803d", fontWeight: 800 }}>
                  بيع {Number(v.saleAmount || 0).toFixed(2)} <CurrencySymbol />
                </span>
              ) : (
                <span style={{ color: "#b91c1c", fontWeight: 700 }}>
                  بدون بيع{v.noSaleReason ? ` — ${v.noSaleReason}` : ""}
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
    )}
  </div>
);
