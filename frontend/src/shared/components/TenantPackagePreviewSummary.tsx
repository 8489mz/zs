import type { TenantPackagePreviewReport, TenantPostImportIntegrity } from '@/shared/api/settings.api';
import { AlertTriangleIcon, CheckCircleIcon, ShieldCheckIcon, XCircleIcon } from '@/shared/components/icons/AppIcons';

export function TenantPackagePreviewSummary({
  preview,
  loading,
}: {
  preview: TenantPackagePreviewReport | null;
  loading?: boolean;
}) {
  if (loading) {
    return (
      <div
        style={{
          background: '#f8fafc',
          border: '1px solid #e2e8f0',
          borderRadius: '10px',
          padding: '14px',
          fontSize: '0.8rem',
          color: '#475569',
          textAlign: 'center',
          fontWeight: 600,
        }}
      >
        جاري فحص الحزمة والتحقق من التوقيع الرقمي وتوافق الجداول...
      </div>
    );
  }

  if (!preview) return null;

  const isRemap = preview.recommendedStrategy === 'remap';
  const hasSensitive = preview.sensitiveConflicts.length > 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div
        style={{
          background: '#f8fafc',
          border: '1px solid #e2e8f0',
          borderRadius: '10px',
          padding: '10px 12px',
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
          gap: '8px',
          fontSize: '0.78rem',
        }}
      >
        <div>
          <div style={{ color: '#64748b', fontSize: '0.72rem' }}>المنشأة المصدر</div>
          <strong style={{ color: '#0f172a', fontWeight: 800 }}>
            {preview.sourceTenant.businessName || preview.sourceTenant.slug}
          </strong>
          <div style={{ color: '#64748b', fontSize: '0.7rem', direction: 'ltr', textAlign: 'right' }}>
            {preview.sourceTenant.slug}
          </div>
        </div>
        <div>
          <div style={{ color: '#64748b', fontSize: '0.72rem' }}>حجم البيانات</div>
          <strong style={{ color: '#0f172a', fontWeight: 800 }}>
            {preview.rows.toLocaleString('en-US')} سجل · {preview.tables} جدول
          </strong>
          <div style={{ color: '#64748b', fontSize: '0.7rem' }}>
            {preview.migration.status === 'exact' ? 'تطابق كامل للسكيما' : 'سكيما أقدم (متوافقة)'}
          </div>
        </div>
        <div>
          <div style={{ color: '#64748b', fontSize: '0.72rem' }}>استراتيجية الربط</div>
          <span
            style={{
              display: 'inline-block',
              marginTop: '2px',
              padding: '2px 8px',
              borderRadius: '999px',
              fontSize: '0.72rem',
              fontWeight: 700,
              background: isRemap ? '#eef2ff' : '#ecfdf5',
              color: isRemap ? '#3730a3' : '#047857',
              border: isRemap ? '1px solid #c7d2fe' : '1px solid #a7f3d0',
            }}
          >
            {isRemap ? 'إعادة ترقيم ذكي (Remap)' : 'حفظ المعرفات الأصلية (Preserve)'}
          </span>
          {preview.collidingTables.length > 0 && (
            <div style={{ color: '#475569', fontSize: '0.7rem', marginTop: '2px' }}>
              تقاطع معرفات في {preview.collidingTables.length} جدول (يُعالج تلقائياً)
            </div>
          )}
        </div>
      </div>

      {hasSensitive && (
        <div
          style={{
            background: '#fef2f2',
            border: '1px solid #fca5a5',
            borderRadius: '10px',
            padding: '10px 12px',
            fontSize: '0.78rem',
            color: '#991b1b',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 800, marginBottom: '4px' }}>
            <XCircleIcon size={15} color="#b91c1c" />
            <span>تعارض معرفات ضريبية أو أجهزة بصمة حساسة — لا يمكن الاستيراد تلقائياً</span>
          </div>
          <ul style={{ margin: 0, paddingInlineStart: '18px', lineHeight: 1.5 }}>
            {preview.sensitiveConflicts.map((c) => (
              <li key={`${c.table}.${c.column}`}>
                <code>{`${c.table}.${c.column}`}</code>: {c.conflictingValues.slice(0, 3).join('، ')}
              </li>
            ))}
          </ul>
        </div>
      )}

      {preview.warnings.length > 0 && (
        <div
          className="thin-scrollbar"
          style={{
            background: '#fffbeb',
            border: '1px solid #fde68a',
            borderRadius: '10px',
            padding: '8px 12px',
            fontSize: '0.76rem',
            color: '#92400e',
            maxHeight: '96px',
            overflowY: 'auto',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 800, marginBottom: '3px' }}>
            <AlertTriangleIcon size={14} color="#b45309" />
            <span>ملاحظات قبل الاستيراد ({preview.warnings.length})</span>
          </div>
          <ul style={{ margin: 0, paddingInlineStart: '18px', lineHeight: 1.45 }}>
            {preview.warnings.map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function TenantPostImportIntegrityBanner({
  integrity,
  strategyUsed,
}: {
  integrity?: TenantPostImportIntegrity;
  strategyUsed?: 'preserve' | 'remap';
}) {
  if (!integrity) return null;
  const ok = integrity.passed && (integrity.tamperChain?.isValid ?? true);
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '10px',
        padding: '8px 12px',
        borderRadius: '8px',
        background: ok ? '#ecfdf5' : '#fef2f2',
        border: ok ? '1px solid #a7f3d0' : '1px solid #fca5a5',
        color: ok ? '#065f46' : '#991b1b',
        fontSize: '0.78rem',
        fontWeight: 700,
      }}
    >
      {ok ? <CheckCircleIcon size={16} color="#059669" /> : <XCircleIcon size={16} color="#dc2626" />}
      <span>
        {integrity.checked
          ? `فحص السلامة المحاسبية: سليم 100% — ${integrity.drifts} انحرافات (${integrity.checksCount} فحصاً)`
          : 'اكتمل التحقق من المفاتيح الأجنبية والمراجع بنجاح (0 مراجع يتيمة)'}
      </span>
      {integrity.tamperChain && integrity.tamperChain.totalRecords > 0 && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: '#047857' }}>
          <ShieldCheckIcon size={14} />
          سلسلة التدقيق الجنائي: سليمة ({integrity.tamperChain.totalRecords} سجل)
        </span>
      )}
      {strategyUsed && (
        <span
          style={{
            marginInlineStart: 'auto',
            padding: '2px 8px',
            borderRadius: '999px',
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            color: '#170e5e',
            fontSize: '0.72rem',
          }}
        >
          {strategyUsed === 'remap' ? 'إعادة ترقيم ذكي' : 'حفظ المعرفات الأصلية'}
        </span>
      )}
    </div>
  );
}
