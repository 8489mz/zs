import type { Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { assertTenantPurchaseFileClaimable } from '../../../core/uploads/tenant-purchase-files';
import type { PurchaseAttachmentDto } from '../dto/upsert-purchase.dto';

/**
 * SA3 closure: a client-supplied attachment fileUrl is a claim, not
 * a fact — it must name a real file already inside the caller
 * tenant's purchases folder (put there by the upload route) before
 * the purchase_attachments row may reference it.
 */
export async function insertClaimedPurchaseAttachments(
  trx: Kysely<Database>,
  params: {
    purchaseId: number;
    tenantId: string;
    accountId: string;
    attachments: PurchaseAttachmentDto[];
  },
): Promise<void> {
  if (!params.attachments.length) return;
  const claimedFileUrls: string[] = [];
  for (const attachment of params.attachments) {
    claimedFileUrls.push(await assertTenantPurchaseFileClaimable(params.tenantId, attachment.fileUrl));
  }
  await trx
    .insertInto('purchase_attachments')
    .values(
      params.attachments.map((attachment, attachmentIndex) => ({
        purchase_id: params.purchaseId,
        file_name: attachment.fileName,
        file_url: claimedFileUrls[attachmentIndex],
        file_size: attachment.fileSize,
        file_type: attachment.fileType,
        tenant_id: params.tenantId,
        account_id: params.accountId,
      })),
    )
    .execute();
}
