import { createHash, randomBytes } from 'node:crypto';

/**
 * Prompt 7 [X10]: per-carrier RFQ magic-link tokens. Each carrier
 * gets its own token bound to (tenant, rfq, shipping_line); only the
 * SHA-256 hash is stored. The old shared per-RFQ token let any holder
 * impersonate any shipping line by naming it in the bid payload.
 */
export function mintCarrierToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString('hex');
  return { raw, hash: hashCarrierToken(raw) };
}

export function hashCarrierToken(raw: string): string {
  return createHash('sha256')
    .update(String(raw || '').trim())
    .digest('hex');
}

/** Strip credentials before persisting a raw bid payload. */
export function stripBidSecrets<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  const clean: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  delete clean.token;
  delete clean.public_quote_token;
  delete clean.carrierToken;
  delete clean.authorization;
  return clean as T;
}
