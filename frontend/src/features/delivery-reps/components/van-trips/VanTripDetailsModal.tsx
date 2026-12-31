import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { vanSalesApi, type TripAdminDetails, type VanPackagingMovement, type VanTripExpense } from '../../api/van-sales.api';
import { VanTripKpiSummary } from '../VanTripKpiSummary';
import { VanTripVisitsSection } from '../VanTripVisitsSection';
import { VanTripSalesTabPane } from './VanTripSalesTabPane';
import { VanTripExtrasAccordion } from './VanTripExtrasAccordion';
import { VanReclassifyCollectionModal, type VanReclassifyTarget } from '../VanReclassifyCollectionModal';

interface VanTripDetailsModalProps {
  tripId: number | null;
  tripDetails?: TripAdminDetails;
  isLoading: boolean;
  fallbackTimezone?: string;
  formatPaymentMethod: (s: { paymentMethod: string }) => string;
  onClose: () => void;
  onStartSettle: (tripId: number) => void;
}

export function VanTripDetailsModal({
  tripId,
  tripDetails,
  isLoading,
  fallbackTimezone,
  formatPaymentMethod,
  onClose,
  onStartSettle,
}: VanTripDetailsModalProps) {
  const [activeTab, setActiveTab] = useState<'sales' | 'visits'>('sales');
  const [reclassifyTarget, setReclassifyTarget] = useState<VanReclassifyTarget | null>(null);

  const { data: adminExpensesData } = useQuery({
    queryKey: ['van-admin-trip-expenses', tripId],
    queryFn: () =>
      tripId ? vanSalesApi.getAdminTripExpenses(tripId) : Promise.resolve({ expenses: [], totalExpenses: 0 }),
    enabled: Boolean(tripId),
  });

  const adminExpenses: VanTripExpense[] = useMemo(() => {
    if (!adminExpensesData) return [];
    if (Array.isArray(adminExpensesData)) return adminExpensesData;
    return (adminExpensesData as { expenses?: VanTripExpense[] }).expenses || [];
  }, [adminExpensesData]);

  const { data: adminPackagingData } = useQuery({
    queryKey: ['van-admin-trip-packaging', tripId],
    queryFn: () => (tripId ? vanSalesApi.getAdminTripPackaging(tripId) : Promise.resolve([])),
    enabled: Boolean(tripId),
  });

  const adminPackaging: VanPackagingMovement[] = useMemo(() => {
    if (!adminPackagingData) return [];
    if (Array.isArray(adminPackagingData)) return adminPackagingData;
    return (adminPackagingData as { movements?: VanPackagingMovement[] }).movements || [];
  }, [adminPackagingData]);

  if (!tripId) return null;

  const vanTimezone = tripDetails?.timezone || fallbackTimezone;
  const salesCount = tripDetails?.sales?.length ?? 0;
  const visitsCount = tripDetails?.visits?.length ?? 0;

  const openGoogleMaps = (lat: number, lng: number) => {
    window.open(`https://www.google.com/maps?q=${lat},${lng}`, '_blank', 'noopener,noreferrer');
  };

  return (
    <StandardDialog
      open={Boolean(tripId)}
      onClose={onClose}
      compact
      maxWidth="940px"
      minHeight="min(560px, 85vh)"
      title={`سجل عمليات ومواقع رحلة التوزيع #${tripId}`}
      subtitle={
        tripDetails?.trip
          ? `المندوب: ${tripDetails.trip.repName} • المركبة: ${tripDetails.trip.vehiclePlate || 'بدون لوحة'} • المستودع: ${tripDetails.trip.sourceWarehouseName}`
          : 'جاري تحميل تفاصيل الرحلة...'
      }
      footerActions={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
          {tripDetails?.trip && tripDetails.trip.status !== 'settled' && (
            <Button
              variant="primary"
              style={{ backgroundColor: '#170e5e', color: '#ffffff' }}
              onClick={() => {
                const targetId = tripDetails.trip.id;
                onClose();
                onStartSettle(targetId);
              }}
            >
              تسوية وإغلاق الرحلة
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            إغلاق
          </Button>
        </div>
      }
    >
      {isLoading || !tripDetails ? (
        <div
          style={{
            minHeight: '340px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#64748b',
            fontWeight: 700,
          }}
          dir="rtl"
        >
          جاري تحميل سجل العمليات والمواقع الجغرافية...
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} dir="rtl">
          <VanTripKpiSummary
            trip={tripDetails.trip}
            expensesTotal={
              adminExpenses.reduce((s, e) => s + Number(e.amount || 0), 0) ||
              Number(tripDetails.trip.tripExpenses || 0)
            }
          />

          {/* Two Clear Tabs: Sales Invoices | Store Visits */}
          <div
            style={{
              display: 'flex',
              gap: '6px',
              background: '#f8fafc',
              padding: '4px',
              borderRadius: '10px',
              border: '1px solid #e2e8f0',
            }}
          >
            {(
              [
                ['sales', 'فواتير المبيعات', salesCount],
                ['visits', 'زيارات المحطات', visitsCount],
              ] as const
            ).map(([key, label, count]) => {
              const active = activeTab === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setActiveTab(key)}
                  style={{
                    flex: 1,
                    height: '34px',
                    borderRadius: '7px',
                    border: active ? '1px solid #170e5e' : '1px solid transparent',
                    background: active ? '#170e5e' : 'transparent',
                    color: active ? '#ffffff' : '#334155',
                    fontSize: '12.5px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    transition: 'none',
                    boxSizing: 'border-box',
                  }}
                >
                  <span>{label}</span>
                  <span
                    className="van-hub-num"
                    style={{
                      fontSize: '11.5px',
                      fontWeight: 700,
                      padding: '0 7px',
                      borderRadius: '999px',
                      background: active ? 'rgba(255,255,255,0.22)' : '#e2e8f0',
                      color: active ? '#ffffff' : '#334155',
                    }}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          {activeTab === 'sales' ? (
            <VanTripSalesTabPane
              sales={tripDetails.sales || []}
              vanTimezone={vanTimezone}
              formatPaymentMethod={formatPaymentMethod}
              onOpenMaps={openGoogleMaps}
              canReclassifySales={
                tripDetails.trip.status === 'open' &&
                tripDetails.trip.settlementStatus !== 'settled' &&
                tripDetails.trip.settlementStatus !== 'submitted_by_rep'
              }
              onReclassifySale={(sale, currentChannel) =>
                setReclassifyTarget({
                  kind: 'sale',
                  id: sale.id,
                  docNo: sale.docNo,
                  amount: sale.total,
                  channel: currentChannel,
                  customerName: sale.customerName,
                  repName: tripDetails.trip.repName || '',
                })
              }
            />
          ) : (
            <VanTripVisitsSection
              visits={tripDetails.visits || []}
              vanTimezone={vanTimezone}
            />
          )}

          <VanReclassifyCollectionModal
            target={reclassifyTarget}
            onClose={() => setReclassifyTarget(null)}
          />

          <VanTripExtrasAccordion
            collections={tripDetails.collections || []}
            vanStock={tripDetails.vanStock || []}
            adminExpenses={adminExpenses}
            adminPackaging={adminPackaging}
            vanTimezone={vanTimezone}
            onOpenMaps={openGoogleMaps}
          />
        </div>
      )}
    </StandardDialog>
  );
}
