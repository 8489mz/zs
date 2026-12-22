import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Prompt 9 SA13: a table number is enumerable (1, 2, 3, ...), so it is
 * a label, never a credential — the same lesson as the order access
 * token. The printed table QR carries a signed token bound to
 * tenant + slug + table; the public bill read requires it and fails
 * closed without it, so guessing a table number exposes no bill.
 * The token is deterministic (printed QRs stay valid) and keyed by
 * the server session secret; rotating that secret rotates every QR.
 */
export const TABLE_BILL_TOKEN_HEADER = 'x-table-token';
export const TABLE_BILL_TOKEN_QUERY = 'tt';

function tableBillSecret(): string {
  const secret = String(process.env.SESSION_CSRF_SECRET || '');
  if (secret.length < 16) throw new Error('SESSION_CSRF_SECRET is required for table bill tokens');
  return secret;
}

export function issueTableBillToken(tenantId: string, slug: string, tableNumber: string): string {
  return createHmac('sha256', tableBillSecret())
    .update(`storefront-table-bill-v1:${tenantId}:${slug.trim().toLowerCase()}:${tableNumber.trim()}`, 'utf8')
    .digest('base64url');
}

export function verifyTableBillToken(presented: unknown, tenantId: string, slug: string, tableNumber: string): boolean {
  if (typeof presented !== 'string') return false;
  const token = presented.trim();
  if (token.length < 16 || token.length > 128) return false;
  let expected: string;
  try {
    expected = issueTableBillToken(tenantId, slug, tableNumber);
  } catch {
    return false;
  }
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
