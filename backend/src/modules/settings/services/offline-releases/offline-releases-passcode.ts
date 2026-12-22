import { BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';

/**
 * Unambiguous Base32 alphabet (32 characters — strictly zero 0, O, 1, I)
 * so operators and customers never confuse visually similar characters over phone/WhatsApp.
 * 32 is an exact power of 2, so `byte & 31` has zero modulo bias.
 */
export const PASSCODE_BASE32_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PASSCODE_ALGO_SCRYPT_V1 = 'scrypt-v1';

const SCRYPT_KEYLEN = 32;
const SCRYPT_OPTIONS: crypto.ScryptOptions = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 32 * 1024 * 1024,
};

export interface ReleasePasscodeHashBundle {
  passcodeHash: string;
  passcodeSalt: string;
  passcodeAlgo: typeof PASSCODE_ALGO_SCRYPT_V1;
}

export interface ReleasePasscodeVerificationRecord {
  passcode?: string | null;
  passcodeHash?: string | null;
  passcodeSalt?: string | null;
  passcodeAlgo?: string | null;
  requiresPasscode?: boolean | null;
}

export interface ReleasePasscodeVerificationResult {
  ok: boolean;
  mode: 'not_required' | 'scrypt_hash' | 'legacy_plaintext';
}

/**
 * Normalize customer/operator passcode input:
 * trim + strip whitespace & hyphens + uppercase.
 */
export function normalizeReleasePasscodeInput(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .replace(/[\s-]+/g, '')
    .toUpperCase();
}

export function isValidPasscodeHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value.trim());
}

export function isValidPasscodeSalt(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{16,128}$/i.test(value.trim());
}

export function isSupportedPasscodeAlgo(value: unknown): value is typeof PASSCODE_ALGO_SCRYPT_V1 {
  return typeof value === 'string' && value.trim().toLowerCase() === PASSCODE_ALGO_SCRYPT_V1;
}

/**
 * Per-release strong random activation passcode (INV-OFFLINE-UPDATE-PASSCODE-RANDOM).
 *
 * Mints 16 unbiased Base32 random characters (80 bits of entropy, free of 0/O/1/I)
 * grouped in 4x4 blocks prefixed by `ZS-<versionDigits>-`, e.g.:
 *   ZS-1143-A7K9-M4P2-X8Q5-R3V6
 * Never derived deterministically from the version and never published in plaintext.
 */
export function generateReleasePasscode(version: string): string {
  const clean = String(version || '')
    .replace(/[^0-9a-zA-Z]/g, '')
    .toUpperCase();
  const bytes = crypto.randomBytes(16);
  let chars = '';
  for (let i = 0; i < 16; i++) {
    chars += PASSCODE_BASE32_ALPHABET[bytes[i] & 31];
  }
  const g1 = chars.slice(0, 4);
  const g2 = chars.slice(4, 8);
  const g3 = chars.slice(8, 12);
  const g4 = chars.slice(12, 16);
  return `ZS-${clean || '100'}-${g1}-${g2}-${g3}-${g4}`;
}

/**
 * Computes a salted scrypt-v1 digest of a normalized activation passcode.
 * Safe to publish in public GitHub manifests (passcodeHash + passcodeSalt + passcodeAlgo)
 * while keeping the plaintext passcode strictly seller-only.
 */
export function hashReleasePasscode(rawPasscode: string, explicitSalt?: string): ReleasePasscodeHashBundle {
  const normalized = normalizeReleasePasscodeInput(rawPasscode);
  if (!normalized) {
    throw new BadRequestException('passcode مطلوب');
  }
  const salt = explicitSalt ? explicitSalt.trim().toLowerCase() : crypto.randomBytes(16).toString('hex');
  if (!isValidPasscodeSalt(salt)) {
    throw new BadRequestException('passcodeSalt غير صالح');
  }
  const derived = crypto.scryptSync(normalized, salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS).toString('hex');
  return {
    passcodeHash: derived,
    passcodeSalt: salt,
    passcodeAlgo: PASSCODE_ALGO_SCRYPT_V1,
  };
}

/**
 * Constant-time verification of a customer-entered passcode against a release record.
 *
 * Priority:
 *  1. `requiresPasscode === false` -> approved immediately (free / urgent hotfix).
 *  2. `passcodeHash` + `passcodeSalt` (`scrypt-v1`) -> verifies via scryptSync + timingSafeEqual
 *     even when plaintext `passcode` is NULL on the customer's local DB.
 *  3. Legacy plaintext `passcode` -> constant-time comparison via SHA-256 + timingSafeEqual.
 *  4. Otherwise fails closed (`BadRequestException`) — never derives a code.
 */
export function verifyReleasePasscode(
  provided: string | null | undefined,
  record: ReleasePasscodeVerificationRecord | null | undefined,
): ReleasePasscodeVerificationResult {
  if (record?.requiresPasscode === false) {
    return { ok: true, mode: 'not_required' };
  }

  const normalizedProvided = normalizeReleasePasscodeInput(provided);

  const hasHash = isValidPasscodeHash(record?.passcodeHash) && isValidPasscodeSalt(record?.passcodeSalt);
  if (hasHash) {
    const algo = (record?.passcodeAlgo || PASSCODE_ALGO_SCRYPT_V1).trim().toLowerCase();
    if (!isSupportedPasscodeAlgo(algo)) {
      throw new BadRequestException('خوارزمية التحقق من كود التفعيل غير مدعومة.');
    }
    if (!normalizedProvided) {
      return { ok: false, mode: 'scrypt_hash' };
    }
    const expectedBuf = Buffer.from(record!.passcodeHash!.trim().toLowerCase(), 'hex');
    const actualBuf = crypto.scryptSync(
      normalizedProvided,
      record!.passcodeSalt!.trim().toLowerCase(),
      SCRYPT_KEYLEN,
      SCRYPT_OPTIONS,
    );
    if (expectedBuf.length !== actualBuf.length) {
      return { ok: false, mode: 'scrypt_hash' };
    }
    return { ok: crypto.timingSafeEqual(expectedBuf, actualBuf), mode: 'scrypt_hash' };
  }

  const legacyPlain = (record?.passcode || '').trim();
  if (legacyPlain) {
    if (!normalizedProvided) {
      return { ok: false, mode: 'legacy_plaintext' };
    }
    const expectedDigest = crypto.createHash('sha256').update(normalizeReleasePasscodeInput(legacyPlain)).digest();
    const actualDigest = crypto.createHash('sha256').update(normalizedProvided).digest();
    return { ok: crypto.timingSafeEqual(expectedDigest, actualDigest), mode: 'legacy_plaintext' };
  }

  throw new BadRequestException('لم يتم تخصيص كود تفعيل لهذا الإصدار بعد.');
}

/**
 * Fail-closed resolution of the expected plaintext passcode (retained for legacy callers).
 */
export function expectedPasscodeOrFail(candidate: string | null | undefined, _version: string): string {
  const expected = (candidate || '').trim();
  if (!expected) {
    throw new BadRequestException('لم يتم تخصيص كود تفعيل لهذا الإصدار بعد.');
  }
  return expected;
}

/** Operator-approved package SHA256: update packages must be pinned out-of-band, never trusted because
 * a user supplied a manifest/passcode in the package itself. */
export function assertTrustedOfflineUpdatePackage(buffer: Buffer, expectedDigest: string | undefined): void {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > 128 * 1024 * 1024) {
    throw new BadRequestException('Update package size exceeds 128 MiB or is empty');
  }
  if (!expectedDigest || !/^[a-f0-9]{64}$/i.test(expectedDigest)) {
    throw new BadRequestException('The trusted update SHA256 must be provisioned on the device');
  }
  const expected = Buffer.from(expectedDigest, 'hex');
  const received = crypto.createHash('sha256').update(buffer).digest();
  if (!crypto.timingSafeEqual(expected, received)) {
    throw new BadRequestException('Update package SHA256 does not match the operator-approved release');
  }
}
