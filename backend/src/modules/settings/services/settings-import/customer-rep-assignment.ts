/**
 * Van customer-import rep assignment parsing (van customer-import
 * package, items 1-3).
 *
 * Sheet formats:
 * - Reps column: one or more rep names separated by a comma
 *   (e.g. "أحمد محمود، محمد علي"). Each name links to the registered
 *   active rep with that exact name (case-insensitive); a numeric
 *   value links by rep id, as the old single-rep column did.
 * - Visit-days column, plain form: day names separated by a comma
 *   (e.g. "الإثنين، الخميس") — unified days for every assigned rep,
 *   exactly the old sheet behaviour.
 * - Visit-days column, per-rep form: "أحمد محمود: الإثنين، الخميس |
 *   محمد علي: الثلاثاء" — stored in metadata.rep_schedules, the same
 *   model the customer screen writes ({ repId, repName, days }), so
 *   each rep sees the shop only on his own days.
 *
 * A name that matches no registered rep is reported back as unlinked
 * (the import warns with the sheet row; the customer still imports).
 * Re-importing the same sheet after registering the rep links him:
 * the customer is matched by phone/name as before, never duplicated.
 */

import { normalizeArabicSearch } from '../../../../common/utils/arabic-search.util';

export interface ImportRepRef {
  id: number;
  name: string;
}

export interface ParsedRepAssignment {
  /** True when the row carries a reps cell or a per-rep days cell. */
  hasAssignment: boolean;
  /** Every rep name the row asks for, in sheet order, deduped. */
  requestedNames: string[];
  /** Linked reps, in sheet order. */
  linkedReps: ImportRepRef[];
  /** Names with no registered rep — the import warns about these. */
  unlinkedNames: string[];
  /** Per-rep schedules (linked reps only); empty in the plain form. */
  repSchedules: Array<{ repId: number; repName: string; days: string[] }>;
  /** True when the days cell used the per-rep "name: days" form. */
  perRepDays: boolean;
  /** Unified visit days (plain form) or the union (per-rep form). */
  visitDays: string[];
  /** True when any visit-days cell was present on the row. */
  hasVisitDays: boolean;
}

const NAME_SEPARATOR = /[,،;؛]/;
const DAY_SEPARATOR = /[,،]/;

export function splitRepNames(cell: string): string[] {
  return cell
    .split(NAME_SEPARATOR)
    .map((name) => name.trim())
    .filter(Boolean);
}

export function splitVisitDays(cell: string): string[] {
  return cell
    .split(DAY_SEPARATOR)
    .map((day) => day.trim())
    .filter(Boolean);
}

/**
 * Parse the per-rep days form. Returns null when the cell is not in
 * that form (no "name:" segment), so the caller falls back to the
 * plain unified-days reading.
 */
export function parsePerRepVisitDays(cell: string): Array<{ repName: string; days: string[] }> | null {
  if (!cell.includes(':') && !cell.includes('：')) return null;
  const segments = cell
    .split('|')
    .map((segment) => segment.trim())
    .filter(Boolean);
  const parsed: Array<{ repName: string; days: string[] }> = [];
  for (const segment of segments) {
    const colon = segment.search(/[:：]/);
    if (colon < 0) return null;
    const repName = segment.slice(0, colon).trim();
    const days = splitVisitDays(segment.slice(colon + 1));
    if (!repName) return null;
    parsed.push({ repName, days });
  }
  return parsed.length > 0 ? parsed : null;
}

function resolveRep(name: string, reps: ImportRepRef[]): ImportRepRef | null {
  const wanted = normalizeArabicSearch(name);
  const byName = reps.find((rep) => normalizeArabicSearch(rep.name) === wanted);
  if (byName) return byName;
  const numericId = Number(name);
  if (Number.isInteger(numericId) && numericId > 0) {
    return reps.find((rep) => rep.id === numericId) || null;
  }
  return null;
}

export function parseCustomerRepAssignment(params: {
  repsCell: string;
  visitDaysCell: string;
  legacyVisitDayCell: string;
  reps: ImportRepRef[];
}): ParsedRepAssignment {
  const perRep = params.visitDaysCell ? parsePerRepVisitDays(params.visitDaysCell) : null;
  const requestedNames: string[] = [];
  const seen = new Set<string>();
  const addName = (name: string) => {
    const key = name.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    requestedNames.push(name.trim());
  };
  for (const name of splitRepNames(params.repsCell)) addName(name);
  if (perRep) for (const entry of perRep) addName(entry.repName);

  const linkedReps: ImportRepRef[] = [];
  const unlinkedNames: string[] = [];
  const linkedByRequested = new Map<string, ImportRepRef>();
  for (const name of requestedNames) {
    const rep = resolveRep(name, params.reps);
    if (rep) {
      linkedByRequested.set(name.trim().toLowerCase(), rep);
      if (!linkedReps.some((linked) => linked.id === rep.id)) linkedReps.push(rep);
    } else {
      unlinkedNames.push(name);
    }
  }

  let visitDays: string[] = [];
  const repSchedules: ParsedRepAssignment['repSchedules'] = [];
  const hasVisitDays = Boolean(params.visitDaysCell || params.legacyVisitDayCell);
  if (perRep) {
    const union: string[] = [];
    for (const entry of perRep) {
      for (const day of entry.days) if (!union.includes(day)) union.push(day);
      const rep = linkedByRequested.get(entry.repName.trim().toLowerCase());
      if (!rep) continue;
      const existing = repSchedules.find((schedule) => schedule.repId === rep.id);
      if (existing) {
        for (const day of entry.days) if (!existing.days.includes(day)) existing.days.push(day);
      } else {
        repSchedules.push({ repId: rep.id, repName: rep.name, days: [...entry.days] });
      }
    }
    // A linked rep named in the reps column but given no days in the
    // per-rep cell keeps an explicit empty schedule: the customer
    // screen reads empty days as "available every day", and the
    // route read honours a present schedule over the unified union.
    for (const rep of linkedReps) {
      if (!repSchedules.some((schedule) => schedule.repId === rep.id)) {
        repSchedules.push({ repId: rep.id, repName: rep.name, days: [] });
      }
    }
    visitDays = union;
  } else if (params.visitDaysCell) {
    visitDays = splitVisitDays(params.visitDaysCell);
  } else if (params.legacyVisitDayCell) {
    visitDays = [params.legacyVisitDayCell.trim()].filter(Boolean);
  }

  return {
    hasAssignment: requestedNames.length > 0,
    requestedNames,
    linkedReps,
    unlinkedNames,
    repSchedules,
    perRepDays: Boolean(perRep),
    visitDays,
    hasVisitDays,
  };
}
