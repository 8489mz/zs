import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import type { VanDayCashKpi } from '../api/van-sales.api';
export function VanDayCashCards({dayKpi,loading}:{dayKpi?:VanDayCashKpi;loading:boolean}){
 return <div style={{display:'grid',gridTemplateColumns:'repeat(3, 1fr)',gap:'14px'}}>{[['إجمالي مبيعات نقطة البيع اليوم',dayKpi?.posSalesTotal],['رصيد أول اليوم (وردية الكاشير)',dayKpi?.openingCash],['إجمالي نقدية اليوم',dayKpi?.dayCashTotal]].map(([label,value])=>(<div key={String(label)} style={{background:'#ffffff',borderRadius:'12px',padding:'16px',border:'1px solid #e2e8f0'}}><span style={{fontSize:'12px',fontWeight:700,color:'#64748b',display:'block'}}>{label}</span><span style={{fontSize:'22px',fontWeight:800,color:'#0f172a',display:'block',marginTop:'4px'}}>{loading||value==null?'—':Number(value).toFixed(2)} <CurrencySymbol /></span></div>))}</div>;
}
