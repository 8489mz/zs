import { useTranslation } from 'react-i18next';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { useState } from 'react';
import { DialogShell } from '@/shared/components/dialog-shell';
import { Button } from '@/shared/ui/button';
import { ClipboardIcon , XIcon } from '@/shared/components/icons/AppIcons';
import { CustomSelect } from '@/shared/ui/custom-select';
import { pharmacyApi } from '../api/pharmacy.api';
import { IconPlus, IconTrash, IconCheck } from './PharmacyIcons';

interface Props {
  open: boolean;
  onClose: () => void;
  onImportSuccess?: () => void;
}

interface InvoiceLine {
  productName: string;
  barcode: string;
  quantity: number;
  bonusQuantity: number;
  publicPrice: number;
  costPrice: number;
  expiryDate: string;
  batchNumber: string;
}

export function DistributorInvoiceImportModal({
  open,
  onClose,
  onImportSuccess,
}: Props) {
  const { t } = useTranslation();
  const [distributor, setDistributor] = useState('الشركة المتحدة للصيادلة (UCP)');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [rawText, setRawText] = useState('');
  const [statusMessage, setStatusMessage] = useState<{ text: string; isError?: boolean } | null>(null);
  const [lines, setLines] = useState<InvoiceLine[]>([
    {
      productName: 'Panadol Extra 500mg',
      barcode: '6221001000018',
      quantity: 10,
      bonusQuantity: 1,
      costPrice: 33.75,
      publicPrice: 45.0,
      expiryDate: '2027-10',
      batchNumber: 'UCP-98124',
    },
    {
      productName: 'Augmentin 1g',
      barcode: '6221008000011',
      quantity: 5,
      bonusQuantity: 0,
      costPrice: 97.5,
      publicPrice: 130.0,
      expiryDate: '2028-03',
      batchNumber: 'UCP-98125',
    },
  ]);
  const [importing, setImporting] = useState(false);

  if (!open) return null;

  const handleAddLine = () => {
    setLines((prev) => [
      ...prev,
      {
        productName: '',
        barcode: '',
        quantity: 1,
        bonusQuantity: 0,
        costPrice: 0,
        publicPrice: 0,
        expiryDate: '2027-12',
        batchNumber: '',
      },
    ]);
  };

  const handleRemoveLine = (index: number) => {
    setLines((prev) => prev.filter((_, i) => i !== index));
  };

  const handleUpdateLine = (index: number, field: keyof InvoiceLine, val: any) => {
    setLines((prev) => {
      const copy = [...prev];
      copy[index] = { ...copy[index], [field]: val };
      return copy;
    });
  };

  const handleParseRawText = () => {
    if (!rawText.trim()) return;
    const rawRows = rawText.split('\n');
    const parsed: InvoiceLine[] = [];

    for (const row of rawRows) {
      if (!row.trim()) continue;
      const parts = row.split(/\t|,|;/);
      if (parts.length >= 2) {
        parsed.push({
          productName: parts[0]?.trim() || 'صنف غير محدد',
          barcode: parts[1]?.trim() || '',
          quantity: Number(parts[2]) || 1,
          bonusQuantity: Number(parts[3]) || 0,
          costPrice: Number(parts[4]) || 0,
          publicPrice: Number(parts[5]) || 0,
          expiryDate: parts[6]?.trim() || '2027-12',
          batchNumber: parts[7]?.trim() || '',
        });
      }
    }

    if (parsed.length > 0) {
      setLines(parsed);
      setStatusMessage({ text: `تم استخراج ${parsed.length} صنف من الفاتورة بنجاح!` });
      setRawText('');
    } else {
      setStatusMessage({ text: 'لم نتمكن من قراءة البيانات. تأكد من فصل الأعمدة بـ Tab أو فاصلة', isError: true });
    }
  };

  const handleImport = async () => {
    const validLines = lines.filter((l) => l.productName.trim() && l.quantity > 0);
    if (validLines.length === 0) {
      setStatusMessage({ text: 'يرجى التأكد من وجود أصناف وكميات صحيحة في الفاتورة', isError: true });
      return;
    }

    setImporting(true);
    setStatusMessage(null);
    try {
      const res = await pharmacyApi.importDistributorInvoice({
        distributor,
        invoiceNumber,
        lines: validLines,
      });

      setStatusMessage({ text: res.message || 'تم استيراد الفاتورة وتحديث الأرصدة والتشغيلات بنجاح!' });
      if (onImportSuccess) onImportSuccess();
      setTimeout(() => {
        onClose();
      }, 1200);
    } catch (err: any) {
      setStatusMessage({ text: 'فشل استيراد الفاتورة: ' + (err?.message || ''), isError: true });
    } finally {
      setImporting(false);
    }
  };

  const totalPublicSum = lines.reduce((acc, l) => acc + (Number(l.quantity) + Number(l.bonusQuantity || 0)) * Number(l.publicPrice || 0), 0);
  const totalCostSum = lines.reduce((acc, l) => acc + Number(l.quantity || 0) * Number(l.costPrice || 0), 0);

  return (
    <DialogShell open={open} onClose={onClose} width="min(1240px, 96vw)" ariaLabel={t('pharmacy.distributor_invoice_import_modal.s0', "استيراد فواتير الموزعين الإلكترونية")}>
      <div dir="rtl" style={{ background: '#ffffff', borderRadius: '10px', padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #e2e8f0', paddingBottom: '12px' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 800, color: '#0f172a' }}>
              {t('pharmacy.distributor_invoice_import_modal.s1', "استيراد فواتير الموزعين الإلكترونية (E-Invoice Importer)")}
            </h3>
            <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: '#64748b' }}>
              {t('pharmacy.distributor_invoice_import_modal.s2', "دعم فواتير (المتحدة للصيادلة UCP، ابن سينا Ibnsina، فارما أوفرسيز) وتحديث المخزون والتشغيلات فوراً")}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{ border: 'none', background: '#f1f5f9', borderRadius: '6px', width: '28px', height: '28px', cursor: 'pointer', fontWeight: 700 }}
          ><XIcon size={16} /></button>
        </div>

        {statusMessage && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              fontSize: '0.8rem',
              fontWeight: 600,
              background: statusMessage.isError ? '#fef2f2' : '#f0fdf4',
              color: statusMessage.isError ? '#b91c1c' : '#166534',
              border: `1px solid ${statusMessage.isError ? '#fecaca' : '#bbf7d0'}`,
            }}
          >
            {statusMessage.text}
          </div>
        )}

        {/* Distributor selection & Invoice metadata */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', background: '#f8fafc', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
          <div>
            <label style={{ fontSize: '0.78rem', fontWeight: 600, color: '#334155', display: 'block', marginBottom: '4px' }}>{t('pharmacy.distributor_invoice_import_modal.s3', "شركة التوزيع / المورد")}</label>
            <CustomSelect
              value={distributor}
              onChange={(val) => setDistributor(val)}
              options={[
                { value: t('pharmacy.distributor_invoice_import_modal.s4', "الشركة المتحدة للصيادلة (UCP)"), label: t('pharmacy.distributor_invoice_import_modal.s5', "الشركة المتحدة للصيادلة (UCP)") },
                { value: t('pharmacy.distributor_invoice_import_modal.s6', "ابن سينا فارما (Ibnsina)"), label: t('pharmacy.distributor_invoice_import_modal.s7', "ابن سينا فارما (Ibnsina)") },
                { value: t('pharmacy.distributor_invoice_import_modal.s8', "فارما أوفرسيز (PharmaOverseas)"), label: t('pharmacy.distributor_invoice_import_modal.s9', "فارما أوفرسيز (PharmaOverseas)") },
                { value: t('pharmacy.distributor_invoice_import_modal.s10', "الشركة المصرية لتجارة الأدوية"), label: t('pharmacy.distributor_invoice_import_modal.s11', "الشركة المصرية لتجارة الأدوية") },
                { value: t('pharmacy.distributor_invoice_import_modal.s12', "مالتي فارما (MultiPharma)"), label: t('pharmacy.distributor_invoice_import_modal.s13', "مالتي فارما (MultiPharma)") },
                { value: t('pharmacy.distributor_invoice_import_modal.s14', "موزع / مخزن أدوية آخر"), label: t('pharmacy.distributor_invoice_import_modal.s15', "موزع / مخزن أدوية آخر") },
              ]}
            />
          </div>


          <div>
            <label style={{ fontSize: '0.78rem', fontWeight: 600, color: '#334155', display: 'block', marginBottom: '4px' }}>{t('pharmacy.distributor_invoice_import_modal.s16', "رقم الفاتورة الإلكترونية")}</label>
            <input
              type="text"
              placeholder={t('pharmacy.distributor_invoice_import_modal.s17', "مثال: INV-260914-0001")}
              value={invoiceNumber}
              onChange={(e) => setInvoiceNumber(e.target.value)}
              className="purchase-prototype-field-input"
              style={{ width: '100%', boxSizing: 'border-box' }}
            />
          </div>

          <div style={{ display: 'flex', gap: '14px', alignItems: 'center', background: '#ffffff', padding: '8px 12px', borderRadius: '6px', border: '1px solid #e2e8f0' }}>
            <div>
              <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{t('pharmacy.distributor_invoice_import_modal.s18', "إجمالي التكلفة:")}</div>
              <div style={{ fontSize: '0.9rem', fontWeight: 800, color: '#0f172a' }}>{totalCostSum.toFixed(2)} <CurrencySymbol /></div>
            </div>
            <div style={{ borderRight: '1px solid #e2e8f0', paddingRight: '14px' }}>
              <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{t('pharmacy.distributor_invoice_import_modal.s19', "قيمة البيع للجمهور:")}</div>
              <div style={{ fontSize: '0.9rem', fontWeight: 800, color: '#16a34a' }}>{totalPublicSum.toFixed(2)} <CurrencySymbol /></div>
            </div>
          </div>
        </div>

        {/* Quick Paste Raw Excel Area */}
        <details style={{ fontSize: '0.78rem', color: '#475569' }}>
          <summary style={{ cursor: 'pointer', fontWeight: 700, color: 'var(--primary, #1e1b4b)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <ClipboardIcon size={16} /> {t('pharmacy.distributor_invoice_import_modal.s20', "لصق بيانات مباشرة من ملف Excel / CSV الموزع")}
          </summary>
          <div style={{ marginTop: '8px', display: 'flex', gap: '8px' }}>
            <textarea
              rows={3}
              placeholder={t('pharmacy.distributor_invoice_import_modal.s21', "انسخ صفوف جدول الفاتورة من ملف الاكسل والصقها هنا مباشرة (الاسم [Tab] الباركود [Tab] الكمية [Tab] البونص [Tab] سعر الشراء [Tab] سعر الجمهور [Tab] الصلاحية)...")}
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              className="purchase-prototype-field-input"
              style={{ width: '100%', fontFamily: 'monospace', fontSize: '0.76rem', boxSizing: 'border-box' }}
            />
            <Button variant="secondary" onClick={handleParseRawText} style={{ whiteSpace: 'nowrap' }}>
              {t('pharmacy.distributor_invoice_import_modal.s22', "معالجة اللصق")}
            </Button>
          </div>
        </details>

        {/* Lines Table */}
        <div style={{ border: '1px solid #e2e8f0', borderRadius: '8px', maxHeight: '320px', overflowY: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem', textAlign: 'right' }}>
            <thead style={{ position: 'sticky', top: 0, background: '#f8fafc', borderBottom: '1px solid #e2e8f0', zIndex: 2 }}>
              <tr style={{ color: '#475569', fontWeight: 700 }}>
                <th style={{ padding: '8px 10px' }}>{t('pharmacy.distributor_invoice_import_modal.s23', "اسم الصنف")}</th>
                <th style={{ padding: '8px 10px' }}>{t('pharmacy.distributor_invoice_import_modal.s24', "الباركود")}</th>
                <th style={{ padding: '8px 10px', width: '70px' }}>{t('pharmacy.distributor_invoice_import_modal.s25', "الكمية")}</th>
                <th style={{ padding: '8px 10px', width: '65px' }}>{t('pharmacy.distributor_invoice_import_modal.s26', "بونص")}</th>
                <th style={{ padding: '8px 10px', width: '90px' }}>{t('pharmacy.distributor_invoice_import_modal.s27', "سعر الشراء")}</th>
                <th style={{ padding: '8px 10px', width: '90px' }}>{t('pharmacy.distributor_invoice_import_modal.s28', "سعر الجمهور")}</th>
                <th style={{ padding: '8px 10px', width: '90px' }}>{t('pharmacy.distributor_invoice_import_modal.s29', "الصلاحية")}</th>
                <th style={{ padding: '8px 10px', width: '90px' }}>{t('pharmacy.distributor_invoice_import_modal.s30', "التشغيلة")}</th>
                <th style={{ padding: '8px 10px', width: '36px' }}></th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, idx) => (
                <tr key={idx} style={{ borderBottom: '1px solid #f1f5f9' }}>
                  <td style={{ padding: '4px 6px' }}>
                    <input
                      type="text"
                      value={line.productName}
                      onChange={(e) => handleUpdateLine(idx, 'productName', e.target.value)}
                      placeholder={t('pharmacy.distributor_invoice_import_modal.s31', "اسم الدواء...")}
                      className="purchase-prototype-field-input"
                      style={{ width: '100%', boxSizing: 'border-box' }}
                    />
                  </td>
                  <td style={{ padding: '4px 6px' }}>
                    <input
                      type="text"
                      value={line.barcode}
                      onChange={(e) => handleUpdateLine(idx, 'barcode', e.target.value)}
                      placeholder="622..."
                      className="purchase-prototype-field-input"
                      style={{ width: '100%', fontFamily: 'monospace', boxSizing: 'border-box' }}
                    />
                  </td>
                  <td style={{ padding: '4px 6px' }}>
                    <input inputMode="decimal"
                      type="number"
                      value={line.quantity}
                      onChange={(e) => handleUpdateLine(idx, 'quantity', Number(e.target.value))}
                      className="purchase-prototype-field-input"
                      style={{ width: '100%', textAlign: 'center', boxSizing: 'border-box' }}
                    />
                  </td>
                  <td style={{ padding: '4px 6px' }}>
                    <input inputMode="decimal"
                      type="number"
                      value={line.bonusQuantity}
                      onChange={(e) => handleUpdateLine(idx, 'bonusQuantity', Number(e.target.value))}
                      className="purchase-prototype-field-input"
                      style={{ width: '100%', textAlign: 'center', color: '#16a34a', boxSizing: 'border-box' }}
                    />
                  </td>
                  <td style={{ padding: '4px 6px' }}>
                    <input inputMode="decimal"
                      type="number"
                      value={line.costPrice}
                      onChange={(e) => handleUpdateLine(idx, 'costPrice', Number(e.target.value))}
                      className="purchase-prototype-field-input"
                      style={{ width: '100%', textAlign: 'center', boxSizing: 'border-box' }}
                    />
                  </td>
                  <td style={{ padding: '4px 6px' }}>
                    <input inputMode="decimal"
                      type="number"
                      value={line.publicPrice}
                      onChange={(e) => handleUpdateLine(idx, 'publicPrice', Number(e.target.value))}
                      className="purchase-prototype-field-input"
                      style={{ width: '100%', textAlign: 'center', fontWeight: 700, boxSizing: 'border-box' }}
                    />
                  </td>
                  <td style={{ padding: '4px 6px' }}>
                    <input
                      type="text"
                      value={line.expiryDate}
                      onChange={(e) => handleUpdateLine(idx, 'expiryDate', e.target.value)}
                      placeholder="YYYY-MM"
                      className="purchase-prototype-field-input"
                      style={{ width: '100%', textAlign: 'center', boxSizing: 'border-box' }}
                    />
                  </td>
                  <td style={{ padding: '4px 6px' }}>
                    <input
                      type="text"
                      value={line.batchNumber}
                      onChange={(e) => handleUpdateLine(idx, 'batchNumber', e.target.value)}
                      placeholder="Batch#"
                      className="purchase-prototype-field-input"
                      style={{ width: '100%', boxSizing: 'border-box' }}
                    />
                  </td>
                  <td style={{ padding: '4px 6px', textAlign: 'center' }}>
                    <button
                      type="button"
                      onClick={() => handleRemoveLine(idx)}
                      style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    >
                      <IconTrash size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Button variant="secondary" onClick={handleAddLine} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <IconPlus size={14} />
            <span>{t('pharmacy.distributor_invoice_import_modal.s32', "+ إضافة سطر صنف جديد")}</span>
          </Button>
          <div style={{ fontSize: '0.78rem', color: '#64748b' }}>
            {t('pharmacy.distributor_invoice_import_modal.s33', "عدد الأصناف بالفاتورة:")} <strong style={{ color: '#0f172a' }}>{lines.length}</strong>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px', borderTop: '1px solid #f1f5f9', paddingTop: '12px' }}>
          <Button variant="secondary" onClick={onClose} disabled={importing}>
            {t('pharmacy.distributor_invoice_import_modal.s34', "إلغاء")}
          </Button>
          <Button
            variant="primary"
            onClick={handleImport}
            disabled={importing || lines.length === 0}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <IconCheck size={15} />
            <span>{importing ? t('pharmacy.distributor_invoice_import_modal.s35', "جاري الاستيراد وتحديث الأرصدة...") : `استيراد الفاتورة وتحديث المخزون (${lines.length} صنف)`}</span>
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}
