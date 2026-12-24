import { useTranslation } from 'react-i18next';
import React, { useEffect, useState } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { StandardDialog, StandardDialogFooter } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { CheckIcon, PrinterIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import {
  VanCollectionReceiptData,
  printVanCollectionThermalReceipt,
  formatVanCollectionShareMessage,
  buildCollectionPrintLines,
} from '../utils/van-collection-receipt.utils';
import { mapPrinterError } from '../utils/printer-error.util';
import { resolveThermalPrinterWidthMm } from '../utils/escpos-printer.util';
import { refreshVanReceiptSettingsLive } from '../api/van-sales/van-receipt-settings-cache';

interface VanCollectionReceiptModalProps {
  receipt: VanCollectionReceiptData | null;
  onClose: () => void;
  warehouseName?: string;
}

export const VanCollectionReceiptModal: React.FC<VanCollectionReceiptModalProps> = ({
  receipt,
  onClose,
  warehouseName,
}) => {
  const { t } = useTranslation();
  const [targetPhone, setTargetPhone] = useState(receipt?.customerPhone || '');
  const [canIosShare, setCanIosShare] = useState(false);
  useEffect(() => {
    let alive = true;
    import('../utils/ios-thermal-share.util')
      .then((m) => { if (alive) setCanIosShare(m.canUseIosThermalShare()); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!receipt) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    void refreshVanReceiptSettingsLive(1200);
  }, [receipt?.receiptNo]);

  if (!receipt) return null;

  const handlePrint = async () => {
    try {
      if (typeof navigator === 'undefined' || navigator.onLine) {
        await refreshVanReceiptSettingsLive(350);
      }
      const widthMm = resolveThermalPrinterWidthMm();
      printVanCollectionThermalReceipt(receipt, { warehouseName, widthMm });
      toast.success(`تم إرسال سند القبض لطابعة الإيصالات الحرارية (${widthMm} مم)`);
    } catch (err: any) {
      toast.error(mapPrinterError(err));
    }
  };

  const handleIosSharePrint = async () => {
    try {
      await refreshVanReceiptSettingsLive(500);
      const m = await import('../utils/ios-thermal-share.util');
      const widthMm = resolveThermalPrinterWidthMm();
      const lines = buildCollectionPrintLines(receipt, widthMm === 58 ? '58mm' : '80mm', { warehouseName });
      await m.shareReceiptPng(lines, widthMm, receipt.receiptNo || 'receipt', handlePrint);
    } catch {
      void handlePrint();
    }
  };

  const handleWhatsAppShare = () => {
    const phoneToUse = targetPhone.trim();
    if (!phoneToUse) {
      toast.warning('يرجى إدخال رقم هاتف العميل لمشاركة السند');
      return;
    }
    const message = formatVanCollectionShareMessage(receipt);
    const cleanPhone = phoneToUse.replace(/[^0-9]/g, '');
    const target = cleanPhone.startsWith('0') ? '2' + cleanPhone : cleanPhone;
    window.open(`https://wa.me/${target}?text=${encodeURIComponent(message)}`, '_blank');
    toast.info('تم فتح تطبيق الواتساب لمشاركة سند القبض');
  };

  return (
    <StandardDialog
      open={true}
      onClose={onClose}
      title={t('delivery_reps.van_collection_receipt_modal.s0', "سند قبض نقدي ميداني")}
      subtitle={`رقم السند: #${receipt.receiptNo || '—'}`}
      badge={t('delivery_reps.van_collection_receipt_modal.s1', "تحصيل نقدية")}
      compact={true}
      width="min(460px, 96vw)"
      footerActions={
        <StandardDialogFooter
          onClose={onClose}
          cancelText={t('delivery_reps.van_collection_receipt_modal.s2', "إغلاق")}
          style={{ flexWrap: 'nowrap', gap: '6px' }}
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
                <span>{t('delivery_reps.van_collection_receipt_modal.s3', "واتساب")}</span>
              </Button>
              {canIosShare && (
                <Button
                  variant="secondary"
                  onClick={handleIosSharePrint}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', borderColor: '#7c3aed', color: '#6d28d9', fontSize: '11.5px', fontWeight: 700, height: '36px', padding: '0 8px', whiteSpace: 'nowrap' }}
                >
                  <PrinterIcon size={13} color="#6d28d9" />
                  <span>{`مشاركة (${resolveThermalPrinterWidthMm()}mm)`}</span>
                </Button>
              )}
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
                <span>{t('delivery_reps.van_collection_receipt_modal.s4', "طباعة السند (80mm)").replace('80', String(resolveThermalPrinterWidthMm()))}</span>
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

        {/* Compact 1-Line Success Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', margin: '0 0 8px' }}>
          <span
            style={{
              width: '24px',
              height: '24px',
              borderRadius: '12px',
              backgroundColor: '#dcfce7',
              color: '#16a34a',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <CheckIcon size={14} color="#059669" strokeWidth={2.5} />
          </span>
          <h3 style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a', margin: 0 }}>
            {t('delivery_reps.van_collection_receipt_modal.s5', "تم تسجيل وقيد التحصيل الميداني بنجاح")}
          </h3>
        </div>

        {/* FINANCIAL SUMMARY CARD */}
        <div
          style={{
            backgroundColor: '#f8fafc',
            padding: '10px',
            borderRadius: '10px',
            fontSize: '11.5px',
            textAlign: 'right',
            marginBottom: '8px',
            border: '1px solid #e2e8f0',
          }}
        >
          {/* Customer & Document Meta */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: '8px',
              borderBottom: '1px solid #e2e8f0',
              paddingBottom: '7px',
              marginBottom: '7px',
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 800, fontSize: '13px', color: '#0f172a' }}>
                {receipt.customerName}
              </div>
              <div style={{ color: '#64748b', fontSize: '11px', marginTop: '1px' }}>
                {receipt.customerAddress ? receipt.customerAddress : t('delivery_reps.van_collection_receipt_modal.s7', "عميل معتمد")}
                {receipt.customerCode ? ` • كود: ${receipt.customerCode}` : ''}
              </div>
            </div>
            <div style={{ textAlign: 'left', flexShrink: 0 }}>
              <span
                style={{
                  display: 'inline-block',
                  backgroundColor: '#eef2ff',
                  color: '#170e5e',
                  padding: '2px 7px',
                  borderRadius: '6px',
                  fontWeight: 800,
                  fontSize: '11px',
                  fontFamily: 'monospace',
                  whiteSpace: 'nowrap',
                }}
              >
                #{receipt.receiptNo}
              </span>
              {receipt.isOffline && (
                <div style={{ fontSize: '10px', color: '#b45309', fontWeight: 700, marginTop: '2px' }}>
                  {t('delivery_reps.van_collection_receipt_modal.s8', "سجل محلي (أوفلاين)")}
                </div>
              )}
            </div>
          </div>

          {/* Paid Amount Banner */}
          <div
            style={{
              backgroundColor: '#ecfdf5',
              border: '1px solid #a7f3d0',
              borderRadius: '8px',
              padding: '7px 10px',
              textAlign: 'center',
              marginBottom: '7px',
            }}
          >
            <div style={{ fontSize: '11px', color: '#065f46', fontWeight: 700 }}>
              {t('delivery_reps.van_collection_receipt_modal.s9', "المبلغ المقبوض نقداً بواسطة المندوب")}
            </div>
            <div style={{ fontSize: '18px', fontWeight: 900, color: '#047857', marginTop: '1px', whiteSpace: 'nowrap' }}>
              {Number(receipt.amount).toFixed(2)} <CurrencySymbol />
            </div>
          </div>

          {/* Balance Comparison Chips — side-by-side */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px', marginBottom: '7px' }}>
            <div
              style={{
                backgroundColor: '#ffffff',
                border: '1px solid #e2e8f0',
                borderRadius: '8px',
                padding: '6px 8px',
                textAlign: 'center',
              }}
            >
              <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 700 }}>{t('delivery_reps.van_collection_receipt_modal.s10', "الرصيد السابق")}</div>
              <div style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a', marginTop: '1px', whiteSpace: 'nowrap' }}>
                {Number(receipt.previousBalance).toFixed(2)} <CurrencySymbol />
              </div>
            </div>

            <div
              style={{
                backgroundColor: Number(receipt.newBalance) > 0 ? '#fff1f2' : '#f0fdf4',
                border: Number(receipt.newBalance) > 0 ? '1px solid #fecdd3' : '1px solid #bbf7d0',
                borderRadius: '8px',
                padding: '6px 8px',
                textAlign: 'center',
              }}
            >
              <div
                style={{
                  fontSize: '10.5px',
                  color: Number(receipt.newBalance) > 0 ? '#9f1239' : '#166534',
                  fontWeight: 700,
                }}
              >
                {t('delivery_reps.van_collection_receipt_modal.s11', "الرصيد المتبقي")}
              </div>
              <div
                style={{
                  fontSize: '13.5px',
                  fontWeight: 900,
                  color: Number(receipt.newBalance) > 0 ? '#be123c' : '#15803d',
                  marginTop: '1px',
                  whiteSpace: 'nowrap',
                }}
              >
                {Number(receipt.newBalance).toFixed(2)} <CurrencySymbol />
              </div>
            </div>
          </div>

          {/* Rep and Timestamp */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: '11px',
              color: '#475569',
              paddingTop: '5px',
              borderTop: '1px dashed #cbd5e1',
            }}
          >
            <span>{t('delivery_reps.van_collection_receipt_modal.s12', "المندوب:")} <b>{receipt.repName || t('delivery_reps.van_collection_receipt_modal.s13', "مندوب التوزيع")}</b></span>
            <span>{t('delivery_reps.van_collection_receipt_modal.s14', "التاريخ:")} {receipt.date ? new Date(receipt.date).toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit', hour12: true }) : t('delivery_reps.van_collection_receipt_modal.s15', "الآن")}</span>
          </div>
        </div>

        {/* WhatsApp Target Phone Input */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            backgroundColor: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: '8px',
            padding: '2px 8px',
          }}
        >
          <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 700, whiteSpace: 'nowrap' }}>
            {t('delivery_reps.van_collection_receipt_modal.s16', "رقم واتساب العميل:")}
          </span>
          <input
            type="tel" inputMode="tel"
            dir="ltr"
            value={targetPhone}
            onChange={(e) => setTargetPhone(e.target.value)}
            placeholder="010XXXXXXXX"
            style={{
              flex: 1,
              height: '30px',
              border: 'none',
              outline: 'none',
              fontSize: '12.5px',
              fontWeight: 700,
              color: '#0f172a',
            }}
          />
        </div>
      </div>
    </StandardDialog>
  );
};
