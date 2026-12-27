import { Kysely, Transaction } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { resolveDocumentUnits, type DocumentUnitClaim } from '../../../common/utils/document-unit-multiplier.engine';
import { CreateBomDto } from '../dto/manufacturing.dto';

/** Recipe lines with the server-decided unit multiplier. */
export async function verifiedBomLines(
  trx: Kysely<Database> | Transaction<Database>,
  tenantId: string,
  lines: CreateBomDto['lines'],
  kept: DocumentUnitClaim[] = [],
): Promise<Array<CreateBomDto['lines'][number] & { unitMultiplier: number }>> {
  const units = await resolveDocumentUnits(
    trx,
    tenantId,
    lines.map((line) => ({ ...line, productId: line.componentProductId })),
    { kept, measures: true },
  );
  return lines.map((line, index) => ({ ...line, unitMultiplier: units[index]?.multiplier ?? 1 }));
}
