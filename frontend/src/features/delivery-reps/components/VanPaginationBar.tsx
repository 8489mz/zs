interface VanPaginationBarProps {
  page: number;
  totalPages: number;
  totalItems: number;
  pageSize: number;
  itemLabel?: string;
  onPageChange: (page: number) => void;
}

export function VanPaginationBar({
  page,
  totalPages,
  totalItems,
  pageSize,
  itemLabel = 'سجل',
  onPageChange,
}: VanPaginationBarProps) {
  if (totalPages <= 1) return null;
  const start = (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, totalItems);

  return (
    <div
      className="van-hub-num"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '8px',
        fontSize: '12px',
        color: '#475569',
      }}
    >
      <span>
        عرض {start}–{end} من {totalItems} {itemLabel}
      </span>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => onPageChange(Math.max(1, page - 1))}
          style={{
            height: '30px',
            padding: '0 10px',
            borderRadius: '7px',
            border: '1px solid #cbd5e1',
            background: page <= 1 ? '#f8fafc' : '#ffffff',
            color: page <= 1 ? '#94a3b8' : '#1e293b',
            fontWeight: 700,
            cursor: page <= 1 ? 'not-allowed' : 'pointer',
          }}
        >
          السابق
        </button>
        <span style={{ fontWeight: 700, color: '#0f172a' }}>
          صفحة {page} من {totalPages}
        </span>
        <button
          type="button"
          disabled={page >= totalPages}
          onClick={() => onPageChange(Math.min(totalPages, page + 1))}
          style={{
            height: '30px',
            padding: '0 10px',
            borderRadius: '7px',
            border: '1px solid #cbd5e1',
            background: page >= totalPages ? '#f8fafc' : '#ffffff',
            color: page >= totalPages ? '#94a3b8' : '#1e293b',
            fontWeight: 700,
            cursor: page >= totalPages ? 'not-allowed' : 'pointer',
          }}
        >
          التالي
        </button>
      </div>
    </div>
  );
}
