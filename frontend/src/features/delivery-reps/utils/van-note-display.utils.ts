/*
 * INV-VAN-TX-TAG-NEVER-DISPLAYED: the internal offline
 * idempotency key was once appended to user-visible notes as a
 * [tx:...] tag (sale, field collection, damaged swap). New sale
 * and collection rows no longer write it (the client_tx_id
 * column is the dedup authority), the damaged swap still stores
 * it because its table has no client_tx_id column, and rows
 * written before the fix still carry it — so every screen that
 * renders a van note strips the tag at display time. The stored
 * value is never mutated; dedup lookups keep working.
 */
export function stripInternalTxTag(note: string | null | undefined): string {
  if (!note) return "";
  const cleaned = note
    .replace(/\s*\[tx:[^\]]*\]/g, "")
    // Internal collection codes/notes are not rep-facing.
    .replace(/\bCOL-[A-Z0-9-]+\b/g, "")
    .replace(/^\s*(تحصيل ميداني|سند تحصيل|تحصيل نقدي)[^:：-]*[:：-]?\s*/u, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[#\-–—:：\s]+|[#\-–—:：\s]+$/g, "")
    .trim();
  return cleaned;
}
