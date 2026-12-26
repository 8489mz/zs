import { normalizeArabicSearch } from '../../../common/utils/arabic-search.util';

export type {
  CustomerRepLedgerEntryInput,
  CustomerRepBalanceItem,
  CustomerRepBalanceBreakdown,
} from '../../../common/utils/customer-rep-balances.util';

/**
 * Extracts all assigned representative IDs from customer metadata,
 * supporting both legacy single `assigned_rep_id` and multi-rep `assigned_rep_ids`.
 */
export function extractAssignedRepIds(metadata: Record<string, any> | string | null | undefined): number[] {
  let metaObj: Record<string, any> | null = null;
  if (metadata) {
    if (typeof metadata === 'string') {
      try {
        metaObj = JSON.parse(metadata);
      } catch {
        metaObj = null;
      }
    } else if (typeof metadata === 'object') {
      metaObj = metadata;
    }
  }
  if (!metaObj) return [];

  const ids = new Set<number>();
  if (Array.isArray(metaObj.assigned_rep_ids)) {
    for (const raw of metaObj.assigned_rep_ids) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
  }
  if (metaObj.assigned_rep_id !== undefined && metaObj.assigned_rep_id !== null) {
    const single = Number(metaObj.assigned_rep_id);
    if (Number.isInteger(single) && single > 0) ids.add(single);
  }
  if (Array.isArray(metaObj.rep_schedules)) {
    for (const item of metaObj.rep_schedules) {
      const n = Number(item?.repId ?? item?.rep_id);
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
  }
  return Array.from(ids);
}

/**
 * INV-VAN-IMPORT-REP-LINK-HEAL: customers imported before their rep
 * was registered (or under a spelling variant) carry no
 * assigned_rep_ids, yet the sheet DID assign them — by rep name
 * and/or by vehicle route ("عربية 9471"). The rep must still see
 * his book; explicit ids, when present, stay authoritative and this
 * fallback never runs. 'exclusive' = this rep alone (opening debt
 * is his), 'shared' = route/name names several reps (customer
 * visible, opening debt stays unassigned until split).
 */
export function customerRouteOrNameAssignment(
  metadata: Record<string, any> | string | null | undefined,
  repName: string,
  vehiclePlate: string,
): 'exclusive' | 'shared' | null {
  let meta: Record<string, any> | null = null;
  if (typeof metadata === 'string') {
    try {
      meta = JSON.parse(metadata);
    } catch {
      meta = null;
    }
  } else if (metadata && typeof metadata === 'object') meta = metadata;
  if (!meta) return null;
  if (extractAssignedRepIds(meta).length > 0) return null;

  const names: string[] = [];
  if (Array.isArray(meta.assigned_rep_names)) names.push(...meta.assigned_rep_names.map(String));
  else if (meta.assigned_rep_name) names.push(...String(meta.assigned_rep_name).split(/[,،;؛]/));
  const cleanNames = names.map((n) => n.trim()).filter(Boolean);
  const wanted = normalizeArabicSearch(repName || '');
  if (wanted && cleanNames.some((n) => normalizeArabicSearch(n) === wanted)) {
    return cleanNames.length === 1 ? 'exclusive' : 'shared';
  }

  const plate = String(vehiclePlate || '').replace(/\D/g, '');
  if (!plate) return null;
  const routes: string[] =
    Array.isArray(meta.routes) && meta.routes.length ? meta.routes.map(String) : meta.route ? [String(meta.route)] : [];
  const routePlates = routes.map((r) => r.replace(/\D/g, '')).filter(Boolean);
  if (routePlates.includes(plate)) return routePlates.length === 1 ? 'exclusive' : 'shared';
  return null;
}
