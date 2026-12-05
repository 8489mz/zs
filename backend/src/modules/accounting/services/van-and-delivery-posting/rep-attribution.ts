import type { DbOrTx, JournalLineDraft } from '../../accounting-posting.service';

/**
 * Rep attribution for van/delivery journal entries (Round 10 A13).
 *
 * Field-collection lines read only "تحصيل ميداني بواسطة مندوب" — no rep
 * name, cost centre "-". The posting layer never received the rep.
 * Callers now thread repId (and repName / costCenterId where they
 * already hold them) into the van slices; this helper resolves the
 * name from delivery_representatives when only the id was threaded
 * and stamps it on the header and every line description, plus the
 * cost centre on the lines when one is supplied.
 *
 * The partner fields are deliberately NOT rewritten: the pooled
 * custody legs carry partnerType 'none' by design (the sale credit,
 * the collection debit and the trip-settlement credit all clear
 * through that one pool), so stamping partner 'rep' on one leg
 * would strand the pool bucket. Attribution rides in the
 * descriptions and in the journal-list join instead. Prospective
 * only — no existing journal is rewritten.
 */
export type RepAttributionParams = {
  repId?: number | null;
  repName?: string | null;
  costCenterId?: number | null;
};

export async function resolveRepAttributionName(
  queryable: DbOrTx,
  tenantId: string,
  params: RepAttributionParams,
): Promise<string> {
  const given = String(params.repName || '').trim();
  if (given) return given;
  const repId = Number(params.repId || 0);
  if (!(repId > 0)) return '';
  const rep = await (queryable as any)
    .selectFrom('delivery_representatives')
    .select(['name', 'full_name'])
    .where('id', '=', repId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  return String(rep?.full_name || rep?.name || '').trim();
}

export function repAttributionSuffix(params: RepAttributionParams, repName: string): string {
  const name = String(repName || '').trim();
  if (name) return ` - المندوب ${name}`;
  const repId = Number(params.repId || 0);
  return repId > 0 ? ` - مندوب #${repId}` : '';
}

/** Stamp rep name + cost centre onto already-built lines (in place). */
export function stampRepAttribution(lines: JournalLineDraft[], params: RepAttributionParams, repName: string): void {
  const suffix = repAttributionSuffix(params, repName);
  const costCenterId = Number(params.costCenterId || 0) > 0 ? Number(params.costCenterId) : null;
  for (const line of lines) {
    if (suffix && !line.description.includes(suffix)) line.description = `${line.description}${suffix}`;
    if (costCenterId && line.costCenterId == null) line.costCenterId = costCenterId;
  }
}
