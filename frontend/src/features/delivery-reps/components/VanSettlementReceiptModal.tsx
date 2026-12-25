import { useTranslation } from 'react-i18next';
import React from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { StandardDialog, StandardDialogFooter } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { CheckIcon, PrinterIcon, ReceiptIcon, AlertTriangleIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import {
  VanSettlementReceiptData,
  buildVanSettlementPrintLines,
  formatVanSettlementShareMessage,
} from '../utils/van-settlement-receipt.utils';
import { mapPrinterError } from '../utils/printer-error.util';
import {
  EscPosPrinterUtil,
  isIosWebBluetooth,
  RASTER_BAND_ROWS,
  RASTER_CONTINUOUS_BAND_ROWS,
  resolveBluetoothPrinterWidth,
  shouldIncludeWebBluetoothPreamble,
} from '../utils/escpos-printer.util';
import { hasNativeVanPrinter, printReceiptLinesNative } from '../utils/native-printer.util';
import { refreshVanReceiptSettingsLive } from '../api/van-sales/van-receipt-settings-cache';

interface VanSettlementReceiptModalProps {
  receipt: VanSettlementReceiptData | null;
  onClose: () => void;
  warehouseName?: string;
}

export const VanSettlementReceiptModal: React.FC<VanSettlementReceiptModalProps> = ({
  receipt,
  onClose,
  warehouseName,
}) => {
  const { t } = useTranslation();
  React.useEffect(() => {
    if (!receipt) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    void refreshVanReceiptSettingsLive(1200);
  }, [receipt?.receiptNo]);

  if (!receipt) return null;

  const isShortage = receipt.variance < -0.05;
  const isSurplus = receipt.variance > 0.05;
  const isMatched = !isShortage && !isSurplus;

  const handlePrint = async () => {
    // Bluetooth only on the rep device: the thermal HTML preview
    // stacked a second clipped copy under this modal in the WebView.
    try {
      if (typeof navigator === 'undefined' || navigator.onLine) {
        await refreshVanReceiptSettingsLive(350);
      }
      const width = resolveBluetoothPrinterWidth();
      const lines = buildVanSettlementPrintLines(receipt, width, { warehouseName });
      if (hasNativeVanPrinter()) {
        const res = printReceiptLinesNative(lines, width);
        if (res.ok) toast.success('تم إرسال سند التوريد للطابعة بلوتوث');
        else toast.error(res.error === 'printer-not-connected' ? 'اتصل بالطابعة الأول من قسم طابعة التطبيق' : res.error || 'تعذرت الطباعة بلوتوث');
        return;
      }
      const bytes = await EscPosPrinterUtil.generateLinesRasterBytes(lines, width, {
        includePreamble: shouldIncludeWebBluetoothPreamble(),
        skipWhiteRows: true,
        bandRows: isIosWebBluetooth() ? RASTER_CONTINUOUS_BAND_ROWS : RASTER_BAND_ROWS,
      });
      const res = await EscPosPrinterUtil.printViaBluetooth(bytes);
      if (res.ok) toast.success('تم إرسال سند التوريد للطابعة بلوتوث');
      else toast.error(res.message || 'تعذرت الطباعة بلوتوث');
    } catch (err: any) {
      toast.error(mapPrinterError(err));
    }
  };

  const handleWhatsAppShare = () => {
    const phoneToUse = (receipt.repPhone || '').trim();
    const message = formatVanSettlementShareMessage(receipt);
    if (phoneToUse) {
      const cleanPhone = phoneToUse.replace(/[^0-9]/g, '');
      const target = cleanPhone.startsWith('0') ? '2' + cleanPhone : cleanPhone;
      window.open(`https://wa.me/${target}?text=${encodeURIComponent(message)}`, '_blank');
    } else {
      window.open(`https://wa.me/?text=${encodeURIComponent(message)}`, '_blank');
    }
    toast.info('تم فتح الواتساب لمشاركة سند التوريد وإخلاء الطرف');
  };

  return (
    <StandardDialog
      open={true}
      onClose={onClose}
      title={t('delivery_reps.van_settlement_receipt_modal.s0', "سند توريد واستلام نقدية الخزينة")}
      subtitle={`سند إخلاء طرف للرحلة #${receipt.tripId} | رقم السند: #${receipt.receiptNo}`}
      badge={t('delivery_reps.van_settlement_receipt_modal.s1', "إبراء عهدة معتمد")}
      compact={true}
      width="min(480px, 96vw)"
      footerActions={
        <StandardDialogFooter
          style={{ flexWrap: 'nowrap', gap: '6px' }}
          onClose={onClose}
          cancelText={t('delivery_reps.van_settlement_receipt_modal.s2', "إغلاق")}
          extraActions={
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'nowrap' }}>
              <Button
                variant="secondary"
                onClick={handleWhatsAppShare}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  borderColor: '#16a34a',
                  color: '#16a34a',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  height: '36px',
                  padding: '0 10px',
                  whiteSpace: 'nowrap',
                }}
              >
                <span>{t('delivery_reps.van_settlement_receipt_modal.s3', "مشاركة السند")}</span>
              </Button>
              <Button
                variant="primary"
                onClick={handlePrint}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  backgroundColor: '#170e5e',
                  color: '#ffffff',
                  fontSize: '12px',
                  fontWeight: 800,
                  height: '36px',
                  padding: '0 12px',
                  whiteSpace: 'nowrap',
                }}
              >
                <PrinterIcon size={14} />
                <span>{t('delivery_reps.van_settlement_receipt_modal.s4', "طباعة السند بلوتوث")}</span>
              </Button>
            </div>
          }
        />
      }
    >
      <div dir="rtl" style={{ textAlign: 'center', width: '100%', boxSizing: 'border-box' }}>
        <style>{`
          @media print {
            body * { visibility: hidden !important; }
            .standard-dialog-overlay, .standard-dialog-shell { display: none !important; }
          }
        `}</style>

        {/* Compact 1-Line Status Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', margin: '0 0 8px' }}>
          <span
            style={{
              width: '26px',
              height: '26px',
              borderRadius: '13px',
              backgroundColor: isMatched ? '#dcfce7' : isShortage ? '#fee2e2' : '#e0f2fe',
              color: isMatched ? '#16a34a' : isShortage ? '#dc2626' : '#0284c7',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {isMatched ? (
              <CheckIcon size={14} strokeWidth={3} />
            ) : isShortage ? (
              <AlertTriangleIcon size={14} strokeWidth={2.5} />
            ) : (
              <ReceiptIcon size={14} strokeWidth={2.5} />
            )}
          </span>
          <h3 style={{ fontSize: '13.5px', fontWeight: 900, color: '#0f172a', margin: 0 }}>
            {t('delivery_reps.van_settlement_receipt_modal.s5', "تم استلام النقدية واعتماد تصفية اليومية")}
          </h3>
        </div>

        {/* Official Voucher Preview Card */}
        <div
          style={{
            backgroundColor: '#ffffff',
            border: '1.5px solid #e2e8f0',
            borderRadius: '12px',
            padding: '14px',
            textAlign: 'right',
            boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          {/* Header Info */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px dashed #e2e8f0', paddingBottom: '8px' }}>
            <div>
              <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600 }}>{t('delivery_reps.van_settlement_receipt_modal.s7', "المندوب المسلِّم:")}</div>
              <div style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>{receipt.repName}</div>
            </div>
            <div style={{ textAlign: 'left' }}>
              <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600 }}>{t('delivery_reps.van_settlement_receipt_modal.s8', "أمين الخزينة المستلم:")}</div>
              <div style={{ fontSize: '13px', fontWeight: 800, color: '#170e5e' }}>{receipt.cashierName}</div>
            </div>
          </div>

          {/* Financial Breakdown Table */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '11.5px', backgroundColor: '#f8fafc', padding: '8px 10px', borderRadius: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: '#475569', fontWeight: 600 }}>
              <span>{t('delivery_reps.van_settlement_receipt_modal.s9', "إجمالي مبيعات الرحلة:")}</span>
              <span style={{ fontWeight: 800, color: '#0f172a' }}>{receipt.salesAmount.toFixed(2)} <CurrencySymbol /></span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: '#15803d', paddingRight: '10px' }}>
              <span>{t('delivery_reps.van_settlement_receipt_modal.s10', "• مبيعات كاش بالسيارة:")}</span>
              <span style={{ fontWeight: 700 }}>+{receipt.cashSales.toFixed(2)}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: '#b45309', paddingRight: '10px' }}>
              <span>{t('delivery_reps.van_settlement_receipt_modal.s11', "• مبيعات آجلة بالذمة:")}</span>
              <span style={{ fontWeight: 700 }}>{receipt.creditSales.toFixed(2)}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: '#0284c7', fontWeight: 700, borderTop: '1px dashed #e2e8f0', paddingTop: '4px' }}>
              <span>{t('delivery_reps.van_settlement_receipt_modal.s12', "تحصيلات نقدية (سندات قبض):")}</span>
              <span style={{ fontWeight: 800 }}>+{receipt.collectionsTotal.toFixed(2)} <CurrencySymbol /></span>
            </div>
            {receipt.cashRefunds > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#dc2626' }}>
                <span>{t('delivery_reps.van_settlement_receipt_modal.s13', "مرتجعات نقدية صُرفت كاش:")}</span>
                <span style={{ fontWeight: 700 }}>-{receipt.cashRefunds.toFixed(2)} <CurrencySymbol /></span>
              </div>
            )}
            {receipt.tripExpenses > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#dc2626' }}>
                <span>{t('delivery_reps.van_settlement_receipt_modal.s14', "مصروفات الرحلة المعتمدة:")}</span>
                <span style={{ fontWeight: 700 }}>-{receipt.tripExpenses.toFixed(2)} <CurrencySymbol /></span>
              </div>
            )}
          </div>

          {/* Net Expected vs Actual Handed Over */}
          <div
            style={{
              backgroundColor: isMatched ? '#ecfdf5' : isShortage ? '#fef2f2' : '#f0f9ff',
              border: `1.5px solid ${isMatched ? '#a7f3d0' : isShortage ? '#fecaca' : '#bae6fd'}`,
              borderRadius: '10px',
              padding: '10px 12px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
              <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 700 }}>
                {t('delivery_reps.van_settlement_receipt_modal.s15', "صافي النقدية المطالب بها:")}
              </span>
              <span style={{ fontSize: '12.5px', fontWeight: 800, color: '#334155' }}>
                {receipt.expectedCash.toFixed(2)} <CurrencySymbol />
              </span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid rgba(0,0,0,0.06)', paddingTop: '6px' }}>
              <span style={{ fontSize: '13px', fontWeight: 900, color: '#0f172a' }}>
                {t('delivery_reps.van_settlement_receipt_modal.s16', "المبلغ المسلَّم فعلياً للخزينة:")}
              </span>
              <span style={{ fontSize: '17px', fontWeight: 900, color: '#0f172a', whiteSpace: 'nowrap', flexShrink: 0 }}>
                {receipt.countedCash.toFixed(2)} <CurrencySymbol />
              </span>
            </div>

            {/* Reconciliation Badge */}
            <div
              style={{
                marginTop: '8px',
                padding: '6px 8px',
                borderRadius: '6px',
                textAlign: 'center',
                fontSize: '11.5px',
                fontWeight: 800,
                backgroundColor: isMatched ? '#dcfce7' : isShortage ? '#fee2e2' : '#e0f2fe',
                color: isMatched ? '#15803d' : isShortage ? '#b91c1c' : '#0369a1',
                border: `1px solid ${isMatched ? '#86efac' : isShortage ? '#fca5a5' : '#7dd3fc'}`,
              }}
            >
              {isMatched
                ? t('delivery_reps.van_settlement_receipt_modal.s17', "الكاش مطابق تماماً للعهدة بنسبة 100% (إبراء ذمة المندوب)")
                : isShortage
                ? <><span style={{ display: 'block', whiteSpace: 'nowrap' }}>عجز نقدي مثبت: {Math.abs(receipt.variance).toFixed(2)} ج.م</span><span style={{ display: 'block' }}>(تم قيده محاسبياً على عهدة المندوب)</span></>
                : <><span style={{ display: 'block', whiteSpace: 'nowrap' }}>فائض نقدي مثبت: +{receipt.variance.toFixed(2)} ج.م</span><span style={{ display: 'block' }}>(تم قيده لحساب المنشأة)</span></>}
            </div>
          </div>

          {/* Stock Variance Alert if Any */}
          {receipt.stockVarianceAmount > 0 && (
            <div
              style={{
                backgroundColor: '#fff1f2',
                border: '1px solid #fecdd3',
                borderRadius: '8px',
                padding: '8px 10px',
                fontSize: '11px',
                color: '#9f1239',
                fontWeight: 700,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <span>{t('delivery_reps.van_settlement_receipt_modal.s19', "عجز بضاعة السيارة بالجرد الفعلي:")}</span>
              <span style={{ fontWeight: 900 }}>{receipt.stockVarianceAmount.toFixed(2)} <CurrencySymbol /></span>
            </div>
          )}

          {/* Clearance Notice */}
          <div style={{ fontSize: '10.5px', color: '#64748b', textAlign: 'center', lineHeight: 1.4 }}>
            {t('delivery_reps.van_settlement_receipt_modal.s20', "هذا السند يعتبر إخلاء طرف نهائي للمندوب عن النقدية المورّدة للرحلة المذكورة بموجب اعتماد المشرف وأمين الخزينة.")}
          </div>
        </div>
      </div>
    </StandardDialog>
  );
};
