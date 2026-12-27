import { useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/shared/components/system-alert';
import { CustomSelect } from '@/shared/ui/custom-select';
import { vanSalesApi, type VanVehicleStockRecord } from '../../api/van-sales.api';

/**
 * INV-VAN-SUPERVISOR-VEHICLE-STOCK (owner 2026-12-27): the goods in
 * each vehicle, the supervisor morning count and returning part/all
 * to the warehouse live HERE — inside إدارة الفان ← أذونات التحميل
 * ← مخزن السيارة — never in the sidebar locations page. Loading
 * more on top goes through the same load-permit create screen,
 * preselected on this rep.
 */
export function VehicleStockPanel({ onLoadMore }: { onLoadMore: (repId: number) => void }) {
  const queryClient = useQueryClient();
  const [selectedRepId, setSelectedRepId] = useState<number | null>(null);
  const [counted, setCounted] = useState<Record<number, string>>({});
  const [returnQty, setReturnQty] = useState<Record<number, string>>({});
  const [mode, setMode] = useState<'keep' | 'return_all' | 'return_part'>('keep');
  const [warehouseId, setWarehouseId] = useState<number | null>(null);
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const clientTxIdRef = useRef<string>('');

  const { data: vehicles = [], isLoading } = useQuery<VanVehicleStockRecord[]>({
    queryKey: ['van-admin-vehicle-stock'],
    queryFn: () => vanSalesApi.listVehicleStock(),
    refetchInterval: 15000,
  });
  const { data: warehouses = [] } = useQuery({
    queryKey: ['admin-warehouses'],
    queryFn: () => vanSalesApi.getAdminWarehouses(),
    staleTime: 60_000,
  });

  const selected = useMemo(
    () => vehicles.find((v) => v.repId === selectedRepId) || vehicles[0] || null,
    [vehicles, selectedRepId],
  );
  const deferred = selected?.pendingDeferredCount || null;

  const refresh = async () => {
    await queryClient.invalidateQueries({
      queryKey: ['van-admin-vehicle-stock'],
    });
    await queryClient.invalidateQueries({
      queryKey: ['van-admin-load-requisitions'],
    });
    await queryClient.invalidateQueries({
      queryKey: ['van-admin-load-requisitions-all-stats'],
    });
  };

  const pickVehicle = (repId: number) => {
    setSelectedRepId(repId);
    setCounted({});
    setReturnQty({});
    setMode('keep');
    setPassword('');
    clientTxIdRef.current = '';
  };

  const submitCount = async () => {
    if (!selected || !deferred) return;
    const uncounted = deferred.items.filter((i) => counted[i.productId] === undefined || counted[i.productId] === '');
    if (uncounted.length > 0) {
      toast.error(`لسه فيه ${uncounted.length} صنف ما اتعدّش — عدّ كل الأصناف الأول`);
      return;
    }
    setSubmitting(true);
    try {
      const res = await vanSalesApi.resolveVehicleStockCount(selected.repId, {
        countedStock: deferred.items.map((i) => ({
          productId: i.productId,
          countedQty: Number(counted[i.productId]),
        })),
        returnMode: mode,
        returnStock:
          mode === 'return_part'
            ? deferred.items
                .map((i) => ({
                  productId: i.productId,
                  qty: Number(returnQty[i.productId] || 0),
                }))
                .filter((r) => r.qty > 0)
            : undefined,
      });
      toast.success(
        res.shortageCost > 0
          ? `تم الجرد — عجز بضاعة ${res.shortageCost} مسجل على المندوب للمراجعة`
          : 'تم الجرد بنجاح، تقدر تحمّل دلوقتي',
      );
      setCounted({});
      setReturnQty({});
      await refresh();
    } catch (err: any) {
      toast.error(err?.message || 'فشل إرسال الجرد');
    } finally {
      setSubmitting(false);
    }
  };

  const submitReturn = async () => {
    if (!selected) return;
    const items = selected.items
      .map((i) => ({
        productId: i.productId,
        qty: Number(returnQty[i.productId] || 0),
      }))
      .filter((r) => r.qty > 0);
    if (items.length === 0) {
      toast.error('اكتب كمية الإرجاع جنب صنف واحد على الأقل، أو دوس «إرجاع الكل»');
      return;
    }
    if (!warehouseId) {
      toast.error('اختر المخزن اللي البضاعة هترجع له');
      return;
    }
    if (!password.trim()) {
      toast.error('ادخل كلمة مرور المشرف لتأكيد الإرجاع');
      return;
    }
    if (!clientTxIdRef.current) {
      clientTxIdRef.current = `vstock-${selected.repId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    setSubmitting(true);
    try {
      const res = await vanSalesApi.returnVehicleStock(selected.repId, {
        warehouseId,
        items,
        supervisorPassword: password,
        clientTxId: clientTxIdRef.current,
      });
      toast.success(`تم إرجاع البضاعة للمخزن بمستند ${res.docNo}`);
      setReturnQty({});
      setPassword('');
      clientTxIdRef.current = '';
      await refresh();
    } catch (err: any) {
      toast.error(err?.message || 'فشل إرجاع البضاعة للمخزن');
    } finally {
      setSubmitting(false);
    }
  };

  const fillReturnAll = () => {
    if (!selected) return;
    const next: Record<number, string> = {};
    for (const item of selected.items) next[item.productId] = String(item.qty);
    setReturnQty(next);
  };

  const inputStyle: React.CSSProperties = {
    width: '84px',
    height: '34px',
    borderRadius: '8px',
    border: '1px solid #cbd5e1',
    padding: '0 8px',
    fontSize: '13px',
    boxSizing: 'border-box',
  };

  if (isLoading) {
    return <div style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>جاري تحميل مخازن السيارات...</div>;
  }
  if (vehicles.length === 0) {
    return (
      <div style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>
        مفيش مناديب فان مسجلين لسه — سجل المندوب وعربيته الأول من بيانات المناديب.
      </div>
    );
  }

  return (
    <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
        {vehicles.map((v) => {
          const isActive = selected?.repId === v.repId;
          return (
            <button
              key={v.repId}
              type="button"
              onClick={() => pickVehicle(v.repId)}
              style={{
                flex: '1 1 200px',
                textAlign: 'right',
                padding: '10px 12px',
                borderRadius: '10px',
                border: isActive ? '1px solid #170e5e' : '1px solid #e2e8f0',
                background: isActive ? '#eef2ff' : '#ffffff',
                cursor: 'pointer',
                fontWeight: 600,
                boxSizing: 'border-box',
              }}
            >
              <div
                style={{
                  fontSize: '13.5px',
                  fontWeight: 800,
                  color: '#0f172a',
                }}
              >
                {v.repName}
                {v.vehiclePlate ? ` — عربية ${v.vehiclePlate}` : ''}
              </div>
              <div style={{ fontSize: '12px', color: '#475569', marginTop: '2px' }}>
                {v.items.length} صنف في العربية · إجمالي {v.totalQty} · قيمة بيع{' '}
                {v.totalRetailValue.toLocaleString('ar-EG')} ج.م
              </div>
              {v.pendingDeferredCount ? (
                <div
                  style={{
                    fontSize: '12px',
                    fontWeight: 800,
                    color: '#b45309',
                    marginTop: '2px',
                  }}
                >
                  جرد صباحي معلّق — لازم يتجرد قبل أي تحميل
                </div>
              ) : v.openTrip ? (
                <div
                  style={{
                    fontSize: '12px',
                    fontWeight: 700,
                    color: '#0369a1',
                    marginTop: '2px',
                  }}
                >
                  رحلة مفتوحة #{v.openTrip.tripId} — المندوب في الشارع
                </div>
              ) : (
                <div
                  style={{
                    fontSize: '12px',
                    color: '#64748b',
                    marginTop: '2px',
                  }}
                >
                  مفيش رحلة مفتوحة
                </div>
              )}
            </button>
          );
        })}
      </div>

      {selected && (
        <div
          style={{
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '12px',
            padding: '14px',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '8px',
              marginBottom: '10px',
            }}
          >
            <h3
              style={{
                margin: 0,
                fontSize: '15px',
                fontWeight: 800,
                color: '#0f172a',
                flex: 1,
              }}
            >
              بضاعة سيارة {selected.repName}
              {selected.vehiclePlate ? ` (${selected.vehiclePlate})` : ''} — {selected.items.length} صنف
            </h3>
            <button
              type="button"
              disabled={Boolean(deferred)}
              title={deferred ? 'اعمل الجرد الصباحي الأول' : undefined}
              onClick={() => onLoadMore(selected.repId)}
              style={{
                padding: '8px 14px',
                borderRadius: '8px',
                border: '1px solid #170e5e',
                background: deferred ? '#e2e8f0' : '#170e5e',
                color: deferred ? '#64748b' : '#ffffff',
                fontWeight: 800,
                fontSize: '12.5px',
                cursor: deferred ? 'not-allowed' : 'pointer',
              }}
            >
              تحميل إضافي على العربية
            </button>
          </div>

          {deferred ? (
            <>
              <p
                style={{
                  fontSize: '12.5px',
                  color: '#475569',
                  lineHeight: 1.6,
                  margin: '0 0 10px',
                }}
              >
                دي بضاعة إغلاق امبارح على الكاش بس. عدّ اللي في العربية دلوقتي، وبعدين اختار: تفضل وتحمّل فوقها، ترجع كلها
                للمخزن، أو ترجع جزء منها. مفيش تحميل جديد قبل الجرد ده.
              </p>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                  maxHeight: '340px',
                  overflowY: 'auto',
                }}
              >
                {deferred.items.map((item) => (
                  <div
                    key={item.productId}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                  >
                    <span
                      style={{
                        flex: 1,
                        fontSize: '12.5px',
                        fontWeight: 700,
                        color: '#334155',
                      }}
                    >
                      {item.productName} (دفتري {item.expectedQty})
                    </span>
                    <input
                      type="number"
                      inputMode="numeric"
                      placeholder="المعدود"
                      aria-label={`المعدود ${item.productName}`}
                      value={counted[item.productId] ?? ''}
                      onChange={(e) =>
                        setCounted((prev) => ({
                          ...prev,
                          [item.productId]: e.target.value,
                        }))
                      }
                      style={inputStyle}
                    />
                    {mode === 'return_part' && (
                      <input
                        type="number"
                        inputMode="numeric"
                        placeholder="يرجع"
                        aria-label={`يرجع ${item.productName}`}
                        value={returnQty[item.productId] ?? ''}
                        onChange={(e) =>
                          setReturnQty((prev) => ({
                            ...prev,
                            [item.productId]: e.target.value,
                          }))
                        }
                        style={{
                          ...inputStyle,
                          width: '72px',
                          border: '1px solid #fcd34d',
                        }}
                      />
                    )}
                  </div>
                ))}
              </div>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  margin: '12px 0',
                }}
              >
                {(
                  [
                    ['keep', 'إبقاء الكل في العربية وتحميل فوقه'],
                    ['return_all', 'إرجاع الكل للمخزن'],
                    ['return_part', 'إرجاع جزء للمخزن (اكتب كمية الإرجاع جنب كل صنف)'],
                  ] as const
                ).map(([value, label]) => (
                  <label
                    key={value}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      fontSize: '12.5px',
                      fontWeight: 700,
                      color: '#334155',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="radio"
                      name="vehicleStockReturnMode"
                      checked={mode === value}
                      onChange={() => setMode(value)}
                    />
                    {label}
                  </label>
                ))}
              </div>
              <button
                type="button"
                disabled={submitting}
                onClick={submitCount}
                style={{
                  width: '100%',
                  height: '40px',
                  borderRadius: '8px',
                  border: 'none',
                  background: '#170e5e',
                  color: '#fff',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                {submitting ? 'جاري إرسال الجرد...' : 'تأكيد الجرد'}
              </button>
            </>
          ) : (
            <>
              {selected.items.length === 0 ? (
                <p style={{ fontSize: '12.5px', color: '#64748b', margin: 0 }}>
                  العربية فاضية — مفيش بضاعة فيها دلوقتي.
                </p>
              ) : (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                    maxHeight: '340px',
                    overflowY: 'auto',
                  }}
                >
                  {selected.items.map((item) => (
                    <div
                      key={item.productId}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                    >
                      <span
                        style={{
                          flex: 1,
                          fontSize: '12.5px',
                          fontWeight: 700,
                          color: '#334155',
                        }}
                      >
                        {item.productName} — في العربية {item.qty}
                      </span>
                      {!selected.openTrip && (
                        <input
                          type="number"
                          inputMode="numeric"
                          placeholder="يرجع"
                          aria-label={`يرجع ${item.productName}`}
                          value={returnQty[item.productId] ?? ''}
                          onChange={(e) =>
                            setReturnQty((prev) => ({
                              ...prev,
                              [item.productId]: e.target.value,
                            }))
                          }
                          style={{
                            ...inputStyle,
                            width: '72px',
                            border: '1px solid #fcd34d',
                          }}
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}
              {selected.openTrip ? (
                <p
                  style={{
                    fontSize: '12.5px',
                    color: '#0369a1',
                    lineHeight: 1.6,
                    margin: '12px 0 0',
                  }}
                >
                  المندوب في الشارع برحلة مفتوحة، فالإرجاع من هنا مقفول عشان البضاعة ما تختفيش من عنده وهو بره. لو عايز
                  تسحب صنف من إذن تحميل معين استخدم «إرجاع للمخزن» من معاينة الإذن، وتقدر تحمّل فوقه من زرار التحميل
                  الإضافي.
                </p>
              ) : (
                selected.items.length > 0 && (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '8px',
                      alignItems: 'end',
                      marginTop: '14px',
                    }}
                  >
                    <div style={{ flex: '1 1 200px' }}>
                      <span
                        style={{
                          fontSize: '11.5px',
                          fontWeight: 700,
                          color: '#475569',
                          display: 'block',
                          marginBottom: '4px',
                        }}
                      >
                        البضاعة ترجع لمخزن
                      </span>
                      <CustomSelect
                        value={warehouseId ? String(warehouseId) : ''}
                        onChange={(val) => setWarehouseId(Number(val))}
                        options={warehouses.map((w) => ({
                          value: String(w.id),
                          label: w.name,
                        }))}
                        placeholder="اختر المخزن..."
                      />
                    </div>
                    <div style={{ flex: '1 1 180px' }}>
                      <span
                        style={{
                          fontSize: '11.5px',
                          fontWeight: 700,
                          color: '#475569',
                          display: 'block',
                          marginBottom: '4px',
                        }}
                      >
                        كلمة مرور المشرف
                      </span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-form-type="other"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        style={{ ...inputStyle, width: '100%', height: '36px' }}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={fillReturnAll}
                      style={{
                        height: '36px',
                        padding: '0 14px',
                        borderRadius: '8px',
                        border: '1px solid #cbd5e1',
                        background: '#f8fafc',
                        fontWeight: 800,
                        fontSize: '12.5px',
                        cursor: 'pointer',
                      }}
                    >
                      إرجاع الكل
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={submitReturn}
                      style={{
                        height: '36px',
                        padding: '0 16px',
                        borderRadius: '8px',
                        border: 'none',
                        background: '#170e5e',
                        color: '#fff',
                        fontWeight: 800,
                        fontSize: '12.5px',
                        cursor: 'pointer',
                      }}
                    >
                      {submitting ? 'جاري الإرجاع...' : 'تأكيد الإرجاع للمخزن'}
                    </button>
                  </div>
                )
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
