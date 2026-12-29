import * as crypto from 'crypto';
import { EMBEDDED_ACTIVATION_PUBLIC_KEY } from '../../modules/activation/activation-public-key';

const SIGNED_CODE_REGEX = /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/;

export interface VerifiedDesktopLicenseIdentity {
  ok: true;
  machineId: string;
  customerName: string;
  plan: string | null;
  expiresAt: string | null;
}

export interface RejectedDesktopLicenseIdentity {
  ok: false;
  reason: 'missing' | 'malformed' | 'invalid_signature' | 'invalid_payload' | 'blocked';
}

export type DesktopLicenseAuthResult = VerifiedDesktopLicenseIdentity | RejectedDesktopLicenseIdentity;

function verifySignedPayload(payloadBase64: string, signatureBase64: string, publicKey: string): boolean {
  if (!publicKey) return false;
  let sig: Buffer;
  try {
    sig = Buffer.from(signatureBase64, 'base64url');
  } catch {
    return false;
  }
  try {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(payloadBase64);
    verifier.end();
    if (verifier.verify(publicKey, sig)) return true;
  } catch {
    // Fall through to Ed25519 verification
  }
  try {
    return crypto.verify(null, Buffer.from(payloadBase64, 'utf8'), publicKey, sig);
  } catch {
    return false;
  }
}

export function resolveDesktopTelemetryPublicKey(options?: { publicKeyOverride?: string; nodeEnv?: string }): string {
  if (options?.publicKeyOverride) return options.publicKeyOverride.trim();
  const env = options?.nodeEnv ?? process.env.NODE_ENV;
  if (env !== 'production') {
    const envKey = String(process.env.ACTIVATION_PUBLIC_KEY || '').trim();
    if (envKey) return envKey;
  }
  return EMBEDDED_ACTIVATION_PUBLIC_KEY.trim();
}

export function parseBlockedMachineIds(raw?: string): Set<string> {
  const source = raw ?? process.env.DESKTOP_TELEMETRY_BLOCKED_MACHINES ?? '';
  return new Set(
    String(source)
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  );
}

/**
 * Cryptographically verifies the Electron desktop license code carried in
 * `X-ZS-License` using the embedded Ed25519 public key (identical to
 * `activation-gate.cjs` and `ActivationService`).
 *
 * Customer identity (`customerName`, `machineId`, `plan`) is extracted ONLY
 * from the signed payload — never trusted from unverified request body fields.
 */
export function verifyDesktopLicenseHeader(
  rawHeader: string | string[] | undefined,
  options?: {
    publicKeyOverride?: string;
    blockedMachinesRaw?: string;
    nodeEnv?: string;
  },
): DesktopLicenseAuthResult {
  const token = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader || '').trim();
  if (!token) {
    return { ok: false, reason: 'missing' };
  }
  if (!SIGNED_CODE_REGEX.test(token)) {
    return { ok: false, reason: 'malformed' };
  }

  const [payloadBase64, signatureBase64] = token.split('.');
  const publicKey = resolveDesktopTelemetryPublicKey(options);
  if (!verifySignedPayload(payloadBase64, signatureBase64, publicKey)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'invalid_payload' };
  }

  const machineId = String(parsed.machineId || '')
    .trim()
    .toUpperCase()
    .slice(0, 64);
  const customerName = String(parsed.customerName || '')
    .trim()
    .slice(0, 160);

  if (!machineId) {
    return { ok: false, reason: 'invalid_payload' };
  }

  const blocked = parseBlockedMachineIds(options?.blockedMachinesRaw);
  if (blocked.has(machineId)) {
    return { ok: false, reason: 'blocked' };
  }

  return {
    ok: true,
    machineId,
    customerName: customerName || `Electron (${machineId.slice(0, 12)})`,
    plan: typeof parsed.plan === 'string' && parsed.plan.trim() ? parsed.plan.trim().slice(0, 64) : null,
    expiresAt: typeof parsed.expiresAt === 'string' && parsed.expiresAt.trim() ? parsed.expiresAt.trim() : null,
  };
}
