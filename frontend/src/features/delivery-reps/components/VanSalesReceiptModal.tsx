import { useTranslation } from 'react-i18next';
import React from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { StandardDialog, StandardDialogFooter } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { CheckIcon, PrinterIcon, SendIcon, CopyIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { cleanWhatsAppPhone } from '@/lib/whatsapp';
import { getCachedAppSettings } from '@/lib/browser';
import {
  VanSaleReceiptData,
  buildVanSalePosDocument,
  printVanSaleThermalReceipt,
  formatVanSaleShareMessage,
  deriveVanSaleSyncStatus,
  formatVanReceiptDateTime,
  resolveVanReceiptIdentity,
} from '../utils/van-sales-receipt.utils';
import { EscPosPrinterUtil, resolveBluetoothPrinterWidth, saveBluetoothPrinterWidth, WEB_BLUETOOTH_PRINT_INTERRUPTED_MESSAGE, WEB_BLUETOOTH_REPRINT_PREFIX_BYTES, webBluetoothPrintProgressMessage, type BluetoothPrinterWidth } from '../utils/escpos-printer.util';
import {
  connectNativePrinter,
  getNativePrinterStatus,
  hasNativeVanPrinter,
  listNativeBondedPrinters,
  listNativeBleScanResults,
  printPosModelNative,
  printTestPosModelNative,
  resolveNativeArabicMethod,
  resolveNativePrinterTransport,
  saveNativeArabicMethod,
  saveNativePrinterTransport,
  startNativeBleScan,
  type NativeArabicMethod,
  type NativePrinterInfo,
  type NativePrinterTransport,
} from '../utils/native-printer.util';

interface VanSalesReceiptModalProps {
  receipt: VanSaleReceiptData | null;
  onClose: () => void;
  warehouseName?: string;
}

export const VanSalesReceiptModal: React.FC<VanSalesReceiptModalProps> = ({
  receipt,
  onClose,
  warehouseName,
}) => {
  const { t } = useTranslation();
  const [targetPhone, setTargetPhone] = React.useState(receipt?.customerPhone || '');
  const [isBluetoothPrinting, setIsBluetoothPrinting] = React.useState(false);
  const [bluetoothPrintPercent, setBluetoothPrintPercent] = React.useState(0);
  // Interrupted Web Bluetooth print: manual reprint affordance only,
  // never an automatic retry (Neon verdict 2026-12-24).
  const [bluetoothPrintInterrupted, setBluetoothPrintInterrupted] = React.useState(false);
  // INV-INVOICE-PARITY-BLUETOOTH-WIDTH-1: remembered per device, default
  // 80mm (the reps' actual printer). The choice survives across sales.
  const [bluetoothWidth, setBluetoothWidth] = React.useState<BluetoothPrinterWidth>(() => resolveBluetoothPrinterWidth());

  // INV-VANREP-PRINTER-BRIDGE-1: native bridge state. Only present inside
  // the APK (window.VanPrinter); in a browser this whole block stays hidden
  // and the existing Web Bluetooth path is used.
  const [isNativePrinter] = React.useState(() => hasNativeVanPrinter());
  const [nativeStatus, setNativeStatus] = React.useState(() => (hasNativeVanPrinter() ? getNativePrinterStatus() : null));
  const [nativeTransport, setNativeTransport] = React.useState<NativePrinterTransport>(() => resolveNativePrinterTransport());
  const [nativeMethod, setNativeMethod] = React.useState<NativeArabicMethod>(() => resolveNativeArabicMethod());
  const [nativePrinters, setNativePrinters] = React.useState<NativePrinterInfo[]>([]);
  const [isNativeConnecting, setIsNativeConnecting] = React.useState(false);
  const [isNativeScanning, setIsNativeScanning] = React.useState(false);
  const [isTestPrinting, setIsTestPrinting] = React.useState(false);
  const bleScanTimerRef = React.useRef<number | null>(null);
  const settingsRefreshPromiseRef = React.useRef<Promise<void> | null>(null);
  const settingsRefreshedRef = React.useRef(false);
  const [canIosShare, setCanIosShare] = React.useState(false);
  // Owner 2026-12-24: «طباعة حرارية» HTML preview is useless on the
  // rep's phone (Android/iPhone) and traps him full-screen; Bluetooth
  // is the rep path. Keep thermal only on a clear desktop (cashier
  // printing for a rep): wide screen + fine pointer, never native APK.
  const [showThermalPrint] = React.useState(() => {
    try {
      return !hasNativeVanPrinter()
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(min-width: 1024px) and (pointer: fine)').matches;
    } catch { return false; }
  });
  // Printer setup collapsed by default on narrow handhelds (Sunmi V2
  // Pro owner photos: receipt modal needed 3 scrolls); choice remembered.
  const [printerSettingsOpen, setPrinterSettingsOpen] = React.useState<boolean>(() => {
    try { return window.localStorage.getItem('zs_van_receipt_printer_settings_open') === '1'; } catch { return false; }
  });
  const togglePrinterSettings = () => {
    setPrinterSettingsOpen((prev) => {
      try { window.localStorage.setItem('zs_van_receipt_printer_settings_open', prev ? '0' : '1'); } catch { /* ignore */ }
      return !prev;
    });
  };
  React.useEffect(() => {
    let alive = true;
    import('../utils/ios-thermal-share.util')
      .then((m) => { if (alive) setCanIosShare(m.canUseIosThermalShare()); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  React.useEffect(() => {
    return () => {
      if (bleScanTimerRef.current !== null) {
        window.clearTimeout(bleScanTimerRef.current);
      }
    };
  }, []);

  const handleNativeTransportChange = (transport: NativePrinterTransport) => {
    setNativeTransport(transport);
    saveNativePrinterTransport(transport);
  };

  const handleNativeMethodChange = (method: NativeArabicMethod) => {
    setNativeMethod(method);
    saveNativeArabicMethod(method);
  };

  const handleNativeSearchPrinters = () => {
    setNativePrinters(listNativeBondedPrinters());
    setNativeStatus(getNativePrinterStatus());
    if (nativeTransport !== 'classic') {
      if (bleScanTimerRef.current !== null) {
        window.clearTimeout(bleScanTimerRef.current);
      }
      setIsNativeScanning(true);
      startNativeBleScan();
      bleScanTimerRef.current = window.setTimeout(() => {
        bleScanTimerRef.current = null;
        setNativePrinters((prev) => {
          const ble = listNativeBleScanResults();
          const seen = new Set(prev.map((p) => p.address));
          return [...prev, ...ble.filter((p) => !seen.has(p.address))];
        });
        setIsNativeScanning(false);
      }, 8500);
    }
  };

  const handleNativeConnect = (address: string) => {
    setIsNativeConnecting(true);
    try {
      const res = connectNativePrinter(address, nativeTransport);
      setNativeStatus(getNativePrinterStatus());
      if (res.ok) toast.success(`تم الاتصال بالطابعة (${res.transport === 'ble' ? 'BLE' : 'كلاسيك'})`);
      else toast.error(res.error || 'تعذر الاتصال بالطابعة');
    } finally {
      setIsNativeConnecting(false);
    }
  };

  const startReceiptSettingsRefresh = React.useCallback(() => {
    const p = import('../api/van-sales.api')
      .then(({ vanSalesApi }) => vanSalesApi.getActiveTrip())
      .then(() => {
        settingsRefreshedRef.current = true;
      })
      .catch(() => undefined);
    settingsRefreshPromiseRef.current = p;
    return p;
  }, []);

  // Pre-warm receipt settings in the background as soon as the modal opens
  // so clicking Print incurs 0ms network wait while STILL delivering fresh
  // toggles (e.g. vanPrintShowWarehouse OFF) to Native APK, Web Bluetooth,
  // iOS Share, Desktop HTML, and WhatsApp share alike.
  React.useEffect(() => {
    if (!receipt) return;
    settingsRefreshedRef.current = false;
    startReceiptSettingsRefresh();
  }, [receipt?.docNo, startReceiptSettingsRefresh]);

  const ensureFreshReceiptSettings = async (maxWaitMs = 1200) => {
    if (settingsRefreshedRef.current) return;
    const inflight = settingsRefreshPromiseRef.current ?? startReceiptSettingsRefresh();
    try {
      await Promise.race([
        inflight,
        new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs)),
      ]);
    } catch {
      /* offline: continue with cached settings */
    }
  };

  const handleNativeTestPrint = async () => {
    setIsTestPrinting(true);
    try {
      await ensureFreshReceiptSettings(1000);
      const res = await printTestPosModelNative(bluetoothWidth);
      setNativeStatus(getNativePrinterStatus());
      if (res.ok) toast.success(`تم إرسال الإيصال التجريبي للطابعة (${res.method === 'raster' ? 'صورة' : 'ترميز'})`);
      else toast.error(res.error === 'printer-not-connected' ? 'اتصل بالطابعة أولاً من القائمة أعلاه' : res.error || 'تعذرت الطباعة التجريبية');
    } finally {
      setIsTestPrinting(false);
    }
  };

  const handleBluetoothWidthChange = (width: BluetoothPrinterWidth) => {
    setBluetoothWidth(width);
    saveBluetoothPrinterWidth(width);
  };

  React.useEffect(() => {
    setBluetoothPrintInterrupted(false);
  }, [receipt?.docNo]);

  React.useEffect(() => {
    if (!receipt) return;
    if (receipt.autoShareWhatsApp && targetPhone.trim()) {
      const timer = setTimeout(() => {
        handleWhatsAppShare();
      }, 350);
      return () => clearTimeout(timer);
    }
  }, []);

  if (!receipt) return null;

  const syncStatus = deriveVanSaleSyncStatus(receipt);

  const buildEscPosReceiptData = () => {
    const identity = resolveVanReceiptIdentity();
    return {
        companyName: identity.storeName,
        companyAddress: identity.address,
        companyPhone: identity.phone,
        logoData: identity.logoData,
        taxNumber: identity.taxNumber,
        customerCode: receipt.customerCode,
        vehiclePlate: receipt.vehiclePlate,
        warehouseName: warehouseName || receipt.warehouseName,
    invoiceNo: receipt.docNo || '—',
    repName: receipt.repName || 'مندوب التوزيع',
    customerName: receipt.customerName || 'عميل نقدي',
    customerPhone: receipt.customerPhone,
    customerAddress: receipt.customerAddress,
    dateStr: formatVanReceiptDateTime(receipt.date).dateTimeStr,
    items: (receipt.items || []).map((it: any) => ({
      name: it.name || it.productName || 'صنف',
      qty: Number(it.qty || 1),
      unitPrice: Number(it.unitPrice || 0),
      lineTotal: Number(it.lineTotal || (it.qty * it.unitPrice) || 0),
      unitName: it.unitName || it.unit || it.packagingUnitName || it.saleUnitName,
      isBonus: Boolean(it.isBonus),
      consumerPrice: it.consumerPrice,
    })),
    subtotal: Number(receipt.subtotal || receipt.total || 0),
    discount: Number(receipt.discount || 0),
    total: Number(receipt.total || 0),
    paymentMethod: receipt.paymentMethod || 'cash',
    // INV-INVOICE-PARITY-BALANCE-BLOCK-1: the ESC/POS bytes carry the
    // same balance block as the HTML receipt — customerTotalBalance is
    // the pre-sale balance, paid resolves the same way.
    paidAmount: receipt.paidAmount ?? receipt.cashPaid,
    customerTotalBalance: receipt.customerTotalBalance,
    remainingBalance: receipt.remainingCredit,
    // Offline/unsynced sale: native/iOS/ESC-POS balance statement
    // carries the management-review line, same as HTML/WhatsApp.
    isOffline: receipt.isOffline,
    };
  };

  const handleBluetoothEscPosPrint = async (forcePicker = false, manualReprint = false) => {
    setIsBluetoothPrinting(true);
    try {
      // Refresh receipt settings BEFORE building the POS document model on
      // BOTH Android Native APK and Web Bluetooth (0ms wait when pre-warmed
      // on modal open, capped at 1.2s otherwise).
      await ensureFreshReceiptSettings(1200);

      // INV-INVOICE-PARITY-CONSUMER-PRICE-1: same setting as the HTML print.
      const showConsumerPrice = getCachedAppSettings()?.printShowConsumerPriceOnReceipt === true;

      // INV-VAN-RECEIPT-UNIFIED-POS-MODEL: ONE canonical POS Cashier document
      // model shared across Native APK, Web Bluetooth (Chrome & Bluefy),
      // iOS Share PNG, Desktop HTML, and WhatsApp share.
      const { document } = buildVanSalePosDocument(receipt, {
        warehouseName,
        showConsumerPrice,
      });

      // INV-VANREP-PRINTER-BRIDGE-1: inside the APK, print the canonical POS
      // model through the native bridge (raster via printEscPos or codepage
      // lines from the same model).
      if (isNativePrinter) {
        const nativeRes = await printPosModelNative(document.model, bluetoothWidth);
        setNativeStatus(getNativePrinterStatus());
        if (nativeRes.ok) {
          toast.success(`تم إرسال الفاتورة للطابعة (${nativeRes.transport === 'ble' ? 'BLE' : 'كلاسيك'} / ${nativeRes.method === 'raster' ? 'صورة' : 'ترميز'})`);
        } else if (nativeRes.error === 'printer-not-connected') {
          toast.error('اتصل بالطابعة أولاً من قسم طابعة التطبيق بالأسفل');
        } else {
          toast.error(nativeRes.error || 'تعذرت الطباعة عبر طابعة التطبيق');
        }
        return;
      }

      // Web Bluetooth (Android Chrome & iPhone Bluefy): render canonical POS
      // model directly to 1-bit GS v 0 raster; fall back to ESC/POS text
      // bytes from the same model only when Canvas is unavailable.
      const receiptBytes = await EscPosPrinterUtil.generatePosModelRasterBytes(document.model, bluetoothWidth)
        .catch(() => EscPosPrinterUtil.generateReceiptBytes(buildEscPosReceiptData(), bluetoothWidth, { showConsumerPrice, model: document.model }));
      // Manual reprint after an interruption starts clean from the
      // beginning on a fresh connection: ESC @ + ESC d 3 first, then
      // the whole receipt. The util enforces the 500ms reconnect
      // settle after the dropped link.
      const bytes = manualReprint
        ? new Uint8Array([...WEB_BLUETOOTH_REPRINT_PREFIX_BYTES, ...receiptBytes])
        : receiptBytes;
      setBluetoothPrintPercent(0);
      const res = await EscPosPrinterUtil.printViaBluetooth(bytes, { forcePicker, onProgress: setBluetoothPrintPercent });
      if (res.ok) {
        setBluetoothPrintInterrupted(false);
        toast.success(res.message);
      } else {
        if (res.interrupted) setBluetoothPrintInterrupted(true);
        toast.error(res.message);
      }
    } catch (err: any) {
      toast.error(err?.message || 'تعذر الاتصال بطابعة البلوتوث المحمولة. يمكنك استخدام زر الطباعة العادي.');
    } finally {
      setIsBluetoothPrinting(false);
    }
  };

  const handleIosSharePrint = async () => {
    try {
      // Short wait cap keeps iOS Safari transient user activation intact
      // (already 0ms once mount refresh has resolved).
      await ensureFreshReceiptSettings(400);
      const m = await import('../utils/ios-thermal-share.util');
      const showConsumerPrice = getCachedAppSettings()?.printShowConsumerPriceOnReceipt === true;
      const { document } = buildVanSalePosDocument(receipt, { warehouseName, showConsumerPrice });
      await m.sharePosReceiptModelPng(document.model, bluetoothWidth === '58mm' ? 58 : 80, receipt.docNo || 'receipt', handlePrint);
    } catch {
      handlePrint();
    }
  };

  const handlePrint = () => {
    try {
      const widthMm = bluetoothWidth === '58mm' ? 58 : 80;
      printVanSaleThermalReceipt(receipt, { warehouseName, widthMm });
      toast.success(`تم تجهيز وإرسال الإيصال الحراري لطابعة الـ ${widthMm} مم`);
    } catch (err: any) {
      toast.error(err?.message || 'تعذر فتح نافذة الطباعة الحرارية');
    }
  };

  const handleCopyReceiptText = () => {
    try {
      const message = formatVanSaleShareMessage(receipt);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(message);
        toast.success('تم نسخ نص الفاتورة بنجاح للحافظة');
      } else {
        const ta = document.createElement('textarea');
        ta.value = message;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        toast.success('تم نسخ نص الفاتورة بنجاح للحافظة');
      }
    } catch {
      toast.error('تعذر نسخ النص تلقائياً');
    }
  };

  const handleWhatsAppShare = () => {
    const phoneToUse = targetPhone.trim();
    if (!phoneToUse) {
      toast.warning('يرجى إدخال رقم هاتف العميل للمشاركة');
      return;
    }
    const message = formatVanSaleShareMessage(receipt);
    const target = cleanWhatsAppPhone(phoneToUse);
    if (!target) {
      toast.warning('رقم هاتف العميل غير صالح لإرسال واتساب');
      return;
    }
    window.open(`https://wa.me/${target}?text=${encodeURIComponent(message)}`, '_blank');
    toast.info('تم فتح تطبيق الواتساب لمشاركة الإيصال');
  };

  return (
    <StandardDialog
      open={true}
      onClose={onClose}
      title={t('delivery_reps.van_sales_receipt_modal.s0', "إيصال الفاتورة الميدانية")}
      subtitle={`رقم الفاتورة: #${receipt.docNo || '—'}`}
      badge={t('delivery_reps.van_sales_receipt_modal.s1', "مبيعات الفان")}
      width="min(500px, 96vw)"
      footerActions={
        <StandardDialogFooter
          onClose={onClose}
          cancelText={t('delivery_reps.van_sales_receipt_modal.s2', "إغلاق")}
          // Owner 2026-12-24: Bluetooth + WhatsApp + close on ONE row.
          style={{ flexWrap: 'nowrap', width: '100%', gap: '6px', position: 'sticky', bottom: 0, backgroundColor: '#ffffff', zIndex: 2, paddingTop: '6px' }}
          extraActions={
            <div style={{ display: 'flex', flexWrap: 'nowrap', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0 }}>
              <Button
                variant="secondary"
                onClick={handleWhatsAppShare}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  borderColor: '#16a34a',
                  color: '#16a34a',
                  backgroundColor: '#f0fdf4',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  height: '38px',
                  flex: 1,
                  minWidth: 0,
                  padding: '0 6px',
                  whiteSpace: 'nowrap',
                }}
              >
                <SendIcon size={14} color="#16a34a" />
                <span>{t('delivery_reps.van_sales_receipt_modal.s3', "مشاركة واتساب")}</span>
              </Button>
              <Button
                variant="secondary"
                onClick={() => handleBluetoothEscPosPrint()}
                disabled={isBluetoothPrinting}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  borderColor: '#0284c7',
                  color: '#0369a1',
                  backgroundColor: '#f0f9ff',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  height: '38px',
                  flex: 1,
                  minWidth: 0,
                  padding: '0 6px',
                  whiteSpace: 'nowrap',
                }}
                title={t('delivery_reps.van_sales_receipt_modal.s4', "طباعة مباشرة لطابعة البلوتوث المحمولة على الحزام (ESC/POS)")}
              >
                <PrinterIcon size={14} color="#0369a1" />
                <span>{isBluetoothPrinting ? webBluetoothPrintProgressMessage(bluetoothPrintPercent) : `${t('delivery_reps.van_sales_receipt_modal.bluetooth_print', "بلوتوث ESC/POS")} (${bluetoothWidth})`}</span>
              </Button>
              {canIosShare && (
                <Button
                  variant="secondary"
                  onClick={handleIosSharePrint}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', borderColor: '#7c3aed', color: '#6d28d9', backgroundColor: '#f5f3ff', fontSize: '11.5px', fontWeight: 700, height: '38px', flex: 1, minWidth: 0, padding: '0 6px', whiteSpace: 'nowrap' }}
                >
                  <PrinterIcon size={14} color="#6d28d9" />
                  <span>{`مشاركة للطباعة (${bluetoothWidth})`}</span>
                </Button>
              )}
              {showThermalPrint && (
              <Button
                variant="primary"
                onClick={handlePrint}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  backgroundColor: '#170e5e',
                  color: '#ffffff',
                  fontSize: '11.5px',
                  fontWeight: 800,
                  height: '38px',
                  flex: 1,
                  minWidth: 0,
                  padding: '0 6px',
                  whiteSpace: 'nowrap',
                }}
              >
                <PrinterIcon size={15} />
                <span>{t('delivery_reps.van_sales_receipt_modal.s7', "طباعة حرارية (80mm)").replace('80', bluetoothWidth === '58mm' ? '58' : '80')}</span>
              </Button>
              )}
            </div>
          }
        />
      }
    >
      <div dir="rtl" style={{ textAlign: 'center', width: '100%', boxSizing: 'border-box' }}>
        {/* Anti-fullscreen-print shield */}
        <style>{`
          @media print {
            body * { visibility: hidden !important; }
            .standard-dialog-overlay, .standard-dialog-shell { display: none !important; }
          }
        `}</style>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', margin: '0 0 8px' }}>
          <span style={{ width: '26px', height: '26px', borderRadius: '13px', backgroundColor: '#dcfce7', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <CheckIcon size={15} color="#059669" strokeWidth={2.5} />
          </span>
          <h3 style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a', margin: 0 }}>
            {t('delivery_reps.van_sales_receipt_modal.s8', "تم إصدار الفاتورة الميدانية بنجاح")}
          </h3>
        </div>

        <button type="button" onClick={togglePrinterSettings} aria-expanded={printerSettingsOpen} style={{ display: 'flex', width: '100%', boxSizing: 'border-box', alignItems: 'center', justifyContent: 'space-between', border: '1px solid #e2e8f0', backgroundColor: '#f8fafc', borderRadius: '8px', padding: '6px 10px', margin: '0 0 8px', fontSize: '12px', fontWeight: 800, color: '#334155', cursor: 'pointer' }}>
          <span>إعدادات الطابعة</span>
          <span>{printerSettingsOpen ? '▲' : '▼'}</span>
        </button>
        {printerSettingsOpen && (<>
        {/* BLUETOOTH PAPER WIDTH (INV-INVOICE-PARITY-BLUETOOTH-WIDTH-1) */}
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '6px', margin: '0 0 12px', fontSize: '12px' }}>
          <span style={{ color: '#64748b', fontWeight: 700 }}>{t('delivery_reps.van_sales_receipt_modal.bluetooth_width', "مقاس طابعة البلوتوث:")}</span>
          {(['80mm', '58mm'] as const).map((w) => (
            <button
              key={w}
              type="button"
              onClick={() => handleBluetoothWidthChange(w)}
              style={{
                border: bluetoothWidth === w ? '1px solid #170e5e' : '1px solid #e2e8f0',
                backgroundColor: bluetoothWidth === w ? '#170e5e' : '#f8fafc',
                color: bluetoothWidth === w ? '#ffffff' : '#334155',
                borderRadius: '6px',
                padding: '4px 12px',
                fontSize: '12px',
                fontWeight: 800,
                cursor: 'pointer',
              }}
            >
              {w === '80mm' ? t('delivery_reps.van_sales_receipt_modal.bluetooth_width_80', "80 مم") : t('delivery_reps.van_sales_receipt_modal.bluetooth_width_58', "58 مم")}
            </button>
          ))}
        </div>

        {/* INTERRUPTED WEB BLUETOOTH PRINT — manual reprint only. */}
        {bluetoothPrintInterrupted && !isNativePrinter && (
          <button
            type="button"
            onClick={() => handleBluetoothEscPosPrint(false, true)}
            disabled={isBluetoothPrinting}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              width: '100%',
              boxSizing: 'border-box',
              border: '1px solid #fca5a5',
              backgroundColor: '#fef2f2',
              color: '#b91c1c',
              borderRadius: '10px',
              padding: '10px 12px',
              margin: '0 0 12px',
              fontSize: '13px',
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            <PrinterIcon size={15} color="#b91c1c" />
            <span>{isBluetoothPrinting ? webBluetoothPrintProgressMessage(bluetoothPrintPercent) : WEB_BLUETOOTH_PRINT_INTERRUPTED_MESSAGE}</span>
          </button>
        )}

        {/* NATIVE APP PRINTER (INV-VANREP-PRINTER-BRIDGE-1) — APK only. */}
        {isNativePrinter && (
          <div style={{ border: '1px solid #bae6fd', backgroundColor: '#f0f9ff', borderRadius: '10px', padding: '10px 12px', margin: '0 0 12px', textAlign: 'right' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '12px', fontWeight: 800, color: '#0369a1' }}>طابعة التطبيق (بلوتوث أصلي):</span>
              <span style={{ fontSize: '12px', fontWeight: 700, color: nativeStatus?.connected ? '#15803d' : '#b91c1c' }}>
                {nativeStatus?.connected ? `متصلة: ${nativeStatus.name || nativeStatus.address || ''} (${nativeStatus.transport === 'ble' ? 'BLE' : 'كلاسيك'})` : 'غير متصلة'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px', alignItems: 'center' }}>
              <span style={{ fontSize: '12px', fontWeight: 700, color: '#64748b' }}>النوع:</span>
              {([['auto', 'تلقائي'], ['classic', 'كلاسيك'], ['ble', 'BLE']] as const).map(([v, label]) => (
                <button key={v} type="button" onClick={() => handleNativeTransportChange(v)} style={{ border: nativeTransport === v ? '1px solid #170e5e' : '1px solid #e2e8f0', backgroundColor: nativeTransport === v ? '#170e5e' : '#ffffff', color: nativeTransport === v ? '#ffffff' : '#334155', borderRadius: '6px', padding: '4px 10px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}>{label}</button>
              ))}
              <span style={{ fontSize: '12px', fontWeight: 700, color: '#64748b', marginInlineStart: '8px' }}>العربي:</span>
              {([['raster', 'صورة'], ['codepage', 'ترميز']] as const).map(([v, label]) => (
                <button key={v} type="button" onClick={() => handleNativeMethodChange(v)} style={{ border: nativeMethod === v ? '1px solid #170e5e' : '1px solid #e2e8f0', backgroundColor: nativeMethod === v ? '#170e5e' : '#ffffff', color: nativeMethod === v ? '#ffffff' : '#334155', borderRadius: '6px', padding: '4px 10px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}>{label}</button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
              <button type="button" onClick={handleNativeSearchPrinters} disabled={isNativeScanning} style={{ border: '1px solid #0284c7', backgroundColor: '#ffffff', color: '#0369a1', borderRadius: '6px', padding: '5px 12px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}>
                {isNativeScanning ? 'جاري البحث...' : 'بحث عن الطابعات'}
              </button>
              <button type="button" onClick={handleNativeTestPrint} disabled={isTestPrinting} style={{ border: '1px solid #15803d', backgroundColor: '#ffffff', color: '#15803d', borderRadius: '6px', padding: '5px 12px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}>
                {isTestPrinting ? 'جاري الطباعة...' : 'طباعة تجريبية'}
              </button>
            </div>
            {nativePrinters.length > 0 && (
              <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                {nativePrinters.map((p) => (
                  <button key={p.address} type="button" onClick={() => handleNativeConnect(p.address)} disabled={isNativeConnecting} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', border: '1px solid #e2e8f0', backgroundColor: '#ffffff', borderRadius: '6px', padding: '6px 10px', fontSize: '12px', fontWeight: 700, color: '#0f172a', cursor: 'pointer', textAlign: 'right' }}>
                    <span>{p.name}</span>
                    <span style={{ color: '#64748b', direction: 'ltr' }}>{p.address} · {p.transport === 'ble' ? 'BLE' : 'كلاسيك'}</span>
                  </button>
                ))}
              </div>
            )}
            {nativePrinters.length === 0 && (
              <p style={{ fontSize: '11px', color: '#64748b', margin: '8px 0 0' }}>إن لم تظهر الطابعة: تأكد من اقترانها بالهاتف من إعدادات البلوتوث أولاً (للكلاسيك)، أو أنها قريبة ومشغلة (لـ BLE).</p>
            )}
          </div>
        )}

        {!isNativePrinter && (
          <button type="button" onClick={() => handleBluetoothEscPosPrint(true)} disabled={isBluetoothPrinting} style={{ border: '1px solid #e2e8f0', backgroundColor: '#ffffff', borderRadius: '6px', padding: '5px 12px', margin: '0 0 8px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}>تغيير الطابعة</button>
        )}
        </>)}
        {/* RECEIPT SUMMARY CARD */}
        <div
          style={{
            backgroundColor: '#f8fafc',
            padding: '10px',
            borderRadius: '12px',
            fontSize: '12px',
            textAlign: 'right',
            border: '1px solid #e2e8f0',
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: '6px 10px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#64748b' }}>{t('delivery_reps.van_sales_receipt_modal.s10', "رقم الفاتورة:")}</span>
            <span style={{ fontFamily: 'monospace', fontWeight: 800, color: '#170e5e', fontSize: '13px' }}>
              #{receipt.docNo}
            </span>
          </div>

          {/* INV-VAN-REP-RECEIPT-SYNC-STATUS: system sale id (positive
              server id only — an offline placeholder id is negative and
              never shown) plus the online / pending-sync badge. */}
          {receipt.saleId != null && receipt.saleId > 0 && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: '#64748b' }}>{t('delivery_reps.van_sales_receipt_modal.sale_id_label', "رقم القيد بالنظام:")}</span>
              <span style={{ fontFamily: 'monospace', fontWeight: 800, color: '#170e5e', fontSize: '13px' }}>
                #{receipt.saleId}
              </span>
            </div>
          )}

          {syncStatus && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: '#64748b' }}>{t('delivery_reps.van_sales_receipt_modal.sync_status_label', "حالة المزامنة:")}</span>
              <span
                style={{
                  fontWeight: 700,
                  color: syncStatus === 'pending-sync' ? '#92400e' : '#166534',
                  backgroundColor: syncStatus === 'pending-sync' ? '#fef3c7' : '#dcfce7',
                  padding: '2px 8px',
                  borderRadius: '6px',
                  fontSize: '11px',
                }}
              >
                {syncStatus === 'pending-sync'
                  ? t('delivery_reps.van_sales_receipt_modal.sync_status_pending', "بانتظار المزامنة")
                  : t('delivery_reps.van_sales_receipt_modal.sync_status_synced', "مُرحّلة للنظام")}
              </span>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#64748b' }}>{t('delivery_reps.van_sales_receipt_modal.s11', "العميل:")}</span>
            <span style={{ fontWeight: 700, color: '#0f172a' }}>
              {receipt.customerName}
              {receipt.customerCode ? ` [${receipt.customerCode.replace(/^#/, '')}]` : ''}
            </span>
          </div>

          {receipt.customerPhone && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: '#64748b' }}>{t('delivery_reps.van_sales_receipt_modal.s12', "هاتف العميل:")}</span>
              <span style={{ fontWeight: 700, color: '#0f172a', direction: 'ltr' }}>
                {receipt.customerPhone}
              </span>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#64748b' }}>{t('delivery_reps.van_sales_receipt_modal.s13', "المندوب / السيارة:")}</span>
            <span style={{ fontWeight: 600, color: '#334155' }}>
              {receipt.repName || t('delivery_reps.van_sales_receipt_modal.s14', "مندوب التوزيع")}
              {receipt.vehiclePlate ? ` (${receipt.vehiclePlate})` : ''}
            </span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#64748b' }}>{t('delivery_reps.van_sales_receipt_modal.s15', "طريقة الدفع:")}</span>
            <span
              style={{
                fontWeight: 700,
                color: receipt.paymentMethod === 'cash' ? '#166534' : (receipt.paymentMethod === 'card' ? '#0369a1' : (receipt.paymentMethod === 'split' ? '#5b21b6' : '#1e40af')),
                backgroundColor: receipt.paymentMethod === 'cash' ? '#dcfce7' : (receipt.paymentMethod === 'card' ? '#e0f2fe' : (receipt.paymentMethod === 'split' ? '#f5f3ff' : '#dbeafe')),
                padding: '2px 8px',
                borderRadius: '6px',
                fontSize: '11px',
              }}
            >
              {receipt.paymentMethod === 'cash'
                ? t('delivery_reps.van_sales_receipt_modal.s16', "نقدي (مسلم للمندوب)")
                : receipt.paymentMethod === 'card'
                ? t('delivery_reps.van_sales_receipt_modal.s17', "شبكة / فيزا")
                : receipt.paymentMethod === 'split'
                ? t('delivery_reps.van_sales_receipt_modal.s18', "دفع مركب (نقدي + آجل)")
                : t('delivery_reps.van_sales_receipt_modal.s19', "آجل (على حساب العميل)")}
            </span>
          </div>

          {receipt.paymentMethod === 'split' && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                backgroundColor: '#faf5ff',
                padding: '6px 10px',
                borderRadius: '8px',
                border: '1px dashed #d8b4fe', gridColumn: '1 / -1',
                fontSize: '11.5px',
              }}
            >
              <span>
                {t('delivery_reps.van_sales_receipt_modal.s20', "المسدد نقداً:")} <strong style={{ color: '#059669' }}>{Number(receipt.paidAmount ?? receipt.cashPaid ?? 0).toFixed(2)} <CurrencySymbol /></strong>
              </span>
              <span>
                {t('delivery_reps.van_sales_receipt_modal.s21', "المتبقي آجل:")} <strong style={{ color: '#b91c1c' }}>{Number(receipt.remainingCredit ?? receipt.creditOwed ?? Math.max(0, Number(receipt.total) - Number(receipt.paidAmount ?? receipt.cashPaid ?? 0))).toFixed(2)} <CurrencySymbol /></strong>
              </span>
            </div>
          )}

          {receipt.packagingBreakdown && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                backgroundColor: '#eef2ff',
                padding: '6px 10px',
                borderRadius: '8px',
                fontSize: '11.5px',
                color: '#170e5e',
                fontWeight: 700, gridColumn: '1 / -1',
              }}
            >
              <span>{t('delivery_reps.van_sales_receipt_modal.s22', "تفقيط الطرود:")}</span>
              <span>
                {receipt.packagingBreakdown.cartonsCount ? `${receipt.packagingBreakdown.cartonsCount} كرتونة | ` : ''}
                {receipt.packagingBreakdown.piecesCount ? `${receipt.packagingBreakdown.piecesCount} قطعة | ` : ''}
                {receipt.packagingBreakdown.itemsCount || receipt.items?.length || 1} {t('delivery_reps.van_sales_receipt_modal.s23', "بنود")}
              </span>
            </div>
          )}

          {/* ITEM LIST PREVIEW */}
          {receipt.items && receipt.items.length > 0 && (
            <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '6px', gridColumn: '1 / -1' }}>
              <div style={{ fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '5px' }}>
                {t('delivery_reps.van_sales_receipt_modal.s24', "بيان الأصناف المباعة (")}{receipt.items.length}):
              </div>
              <div
                style={{
                  maxHeight: '110px',
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                  paddingLeft: '2px',
                }}
                className="thin-scrollbar"
              >
                {receipt.items.map((it, idx) => (
                  <div
                    key={idx}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      backgroundColor: '#ffffff',
                      border: '1px solid #f1f5f9',
                      padding: '5px 8px',
                      borderRadius: '6px',
                      fontSize: '11px',
                    }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      <span style={{ fontWeight: 600, color: '#0f172a' }}>
                        {it.name}{' '}
                        <span style={{ color: '#64748b', fontSize: '10px' }}>
                          × {it.qty} {it.unitName || ''}
                        </span>
                      </span>
                      {it.consumerPrice != null && Number(it.consumerPrice) > 0 ? (
                        <span style={{ fontSize: '9.5px', color: '#1d4ed8', fontWeight: 600 }}>
                          {t('delivery_reps.van_sales_receipt_modal.s25', "سعر المستهلك:")} {Number(it.consumerPrice).toFixed(2)} <CurrencySymbol />
                          {Number(it.consumerPrice) > Number(it.unitPrice) ? ` (هامش المحل: ${(Number(it.consumerPrice) - Number(it.unitPrice)).toFixed(2)})` : ''}
                        </span>
                      ) : null}
                      {it.unitOfferSavings != null && Number(it.unitOfferSavings) > 0 ? (
                        <span style={{ fontSize: '9.5px', color: '#15803d', fontWeight: 600 }}>
                          {t('delivery_reps.van_sales_receipt_modal.s26', "وفر العرض:")} {Number(it.unitOfferSavings).toFixed(2)} <CurrencySymbol />
                        </span>
                      ) : null}
                    </div>
                    <span style={{ fontWeight: 700, color: '#170e5e' }}>
                      {(it.lineTotal != null ? it.lineTotal : it.qty * it.unitPrice).toFixed(2)}{' '}
                      <CurrencySymbol />
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {receipt.deliveryProofPhoto && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                paddingTop: '6px',
                borderTop: '1px solid #e2e8f0',
              }}
            >
              <span style={{ color: '#64748b' }}>{t('delivery_reps.van_sales_receipt_modal.s27', "صورة إثبات التسليم:")}</span>
              <img
                src={receipt.deliveryProofPhoto}
                alt="Proof"
                style={{
                  width: '46px',
                  height: '46px',
                  borderRadius: '6px',
                  objectFit: 'cover',
                  border: '1px solid #cbd5e1',
                }}
              />
            </div>
          )}

          {receipt.subtotal != null && (receipt.discount ?? 0) > 0 && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                color: '#64748b',
                fontSize: '11.5px',
                paddingTop: '4px',
              }}
            >
              <span>{t('delivery_reps.van_sales_receipt_modal.s28', "المجموع الفرعي (قبل الخصم):")}</span>
              <span style={{ fontWeight: 700 }}>
                {Number(receipt.subtotal).toFixed(2)} <CurrencySymbol />
              </span>
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              backgroundColor: (receipt.discount ?? 0) > 0 ? '#fef2f2' : '#f8fafc',
              border: `1px solid ${(receipt.discount ?? 0) > 0 ? '#fecaca' : '#e2e8f0'}`,
              padding: '6px 10px',
              borderRadius: '6px',
              fontSize: '11.5px',
              color: (receipt.discount ?? 0) > 0 ? '#b91c1c' : '#475569',
              fontWeight: 700, gridColumn: '1 / -1',
            }}
          >
            <span>{t('delivery_reps.van_sales_receipt_modal.s29', "إجمالي الخصومات والعروض:")}</span>
            <span style={{ fontWeight: 800 }}>
              {Number(receipt.discount || 0).toFixed(2)} <CurrencySymbol />
            </span>
          </div>

          {/* INV-VAN-PRICE-LIST-WIRING: the system cash-discount
              portion of the combined discount above, shown as a
              separate "of which" line (rep discount is the
              remainder). Shown only when the setting applied. */}
          {(receipt.systemCashDiscountAmount ?? 0) > 0 && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                color: '#64748b',
                fontSize: '11.5px',
                paddingTop: '4px',
              }}
            >
              <span>{t('delivery_reps.van_sales_receipt_modal.s37', "منها: خصم الدفع النقدي:")}</span>
              <span style={{ fontWeight: 700 }}>
                {Number(receipt.systemCashDiscountAmount || 0).toFixed(2)} <CurrencySymbol />
              </span>
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              color: '#0f172a',
              fontWeight: 800,
              paddingTop: '8px',
              borderTop: '1.5px solid #cbd5e1',
              fontSize: '14px', gridColumn: '1 / -1',
            }}
          >
            <span>{t('delivery_reps.van_sales_receipt_modal.s30', "الإجمالي المستحق:")}</span>
            <span style={{ color: '#166534', fontSize: '15px' }}>
              {Number(receipt.total).toFixed(2)} <CurrencySymbol />
            </span>
          </div>
        </div>

        {/* INSTANT WHATSAPP DIRECT SHARE CARD */}
        <div
          style={{
            backgroundColor: '#f0fdf4',
            border: '1.5px solid #86efac',
            borderRadius: '12px',
            padding: '8px 10px',
            marginTop: '8px',
            textAlign: 'right',
            boxSizing: 'border-box',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <SendIcon size={16} color="#15803d" />
              <span style={{ fontSize: '13px', fontWeight: 800, color: '#166534' }}>
                {t('delivery_reps.van_sales_receipt_modal.s31', "مشاركة الفاتورة للعميل عبر واتساب")}
              </span>
            </div>
            <button
              type="button"
              onClick={handleCopyReceiptText}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                padding: '4px 8px',
                fontSize: '11px',
                fontWeight: 700,
                color: '#15803d',
                backgroundColor: '#ffffff',
                border: '1px solid #bbf7d0',
                borderRadius: '6px',
                cursor: 'pointer',
              }}
              title={t('delivery_reps.van_sales_receipt_modal.s32', "نسخ نص الفاتورة للحافظة لمشاركتها بأي وسيلة")}
            >
              <CopyIcon size={12} color="#15803d" />
              <span>{t('delivery_reps.van_sales_receipt_modal.s33', "نسخ النص")}</span>
            </button>
          </div>

          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <input
              type="tel"
              inputMode="tel"
              placeholder={t('delivery_reps.van_sales_receipt_modal.s35', "رقم هاتف العميل (مثال: 01012345678)...")}
              value={targetPhone}
              onChange={(e) => setTargetPhone(e.target.value)}
              style={{
                flex: 1,
                height: '38px',
                padding: '0 10px',
                borderRadius: '8px',
                border: '1px solid #86efac',
                backgroundColor: '#ffffff',
                fontSize: '13px',
                fontWeight: 700,
                color: '#0f172a',
                direction: 'ltr',
                textAlign: 'right',
                boxSizing: 'border-box',
              }}
            />
            <Button
              type="button"
              variant="primary"
              onClick={handleWhatsAppShare}
              style={{
                height: '38px',
                backgroundColor: '#16a34a',
                borderColor: '#15803d',
                color: '#ffffff',
                fontSize: '12.5px',
                fontWeight: 800,
                padding: '0 14px',
                borderRadius: '8px',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                whiteSpace: 'nowrap',
                boxShadow: '0 2px 6px rgba(22, 163, 74, 0.25)',
              }}
            >
              <SendIcon size={14} color="#ffffff" />
              <span>{t('delivery_reps.van_sales_receipt_modal.s36', "إرسال واتساب")}</span>
            </Button>
          </div>
        </div>
      </div>
    </StandardDialog>
  );
};
