import type { Kysely } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { assertRegistryRelease, isApprovedPatchUrl, normalizeReleaseSha256 } from './offline-releases-channel';
import {
  PASSCODE_ALGO_SCRYPT_V1,
  hashReleasePasscode,
  isSupportedPasscodeAlgo,
  isValidPasscodeHash,
  isValidPasscodeSalt,
  verifyReleasePasscode,
} from './offline-releases-passcode';

export interface SetReleasePasscodeOptions {
  passcode: string;
  passcodeHash?: string;
  passcodeSalt?: string;
  passcodeAlgo?: string;
  confirmPublishedMismatch?: boolean;
}

export class OfflineReleasesAdmin {
  constructor(private readonly db: Kysely<Database>) {}

  // ─── Admin ────────────────────────────────────────────────────────────────

  async listReleases(_auth: AuthContext) {
    const rows = await this.db.selectFrom('offline_releases').selectAll().orderBy('created_at', 'desc').execute();

    return rows.map((r) => {
      const hasPublishedHash = Boolean(
        isValidPasscodeHash(r.passcode_hash) && isValidPasscodeSalt(r.passcode_salt) && isApprovedPatchUrl(r.patch_url),
      );
      return {
        id: r.id,
        version: r.version,
        changelog: r.changelog,
        patchUrl: r.patch_url,
        sha256: r.sha256 ?? null,
        isActive: r.is_active,
        passcode: r.passcode,
        passcodeHash: r.passcode_hash ?? null,
        passcodeSalt: r.passcode_salt ?? null,
        passcodeAlgo: r.passcode_algo ?? null,
        hasPublishedHash,
        requiresPasscode: r.requires_passcode ?? true,
        promotedBy: r.promoted_by,
        promotedAt: r.promoted_at,
        createdAt: r.created_at,
      };
    });
  }

  async getReleasePasscode(_auth: AuthContext, id: number) {
    const release = await this.db.selectFrom('offline_releases').selectAll().where('id', '=', id).executeTakeFirst();

    if (!release) throw new NotFoundException('الإصدار غير موجود');

    return {
      ok: true,
      version: release.version,
      passcode: release.passcode ?? null,
      passcodeHash: release.passcode_hash ?? null,
      passcodeSalt: release.passcode_salt ?? null,
      passcodeAlgo: release.passcode_algo ?? null,
      hasPublishedHash: Boolean(
        isValidPasscodeHash(release.passcode_hash) &&
        isValidPasscodeSalt(release.passcode_salt) &&
        isApprovedPatchUrl(release.patch_url),
      ),
      requiresPasscode: release.requires_passcode ?? true,
    };
  }

  /**
   * Provision (or rotate) the activation passcode for a release.
   *
   * Anti-mismatch safeguard: if the release is already published on the approved
   * GitHub channel with a scrypt-v1 passcodeHash:
   *  - Saving the ORIGINAL matching plaintext passcode (e.g. from passcode-<ver>.txt)
   *    succeeds and preserves the exact published hash/salt (zero mismatch).
   *  - Supplying an updated matching bundle { passcode, passcodeHash, passcodeSalt }
   *    (e.g. from publish-ota-update.cjs) verifies parity and stores them together.
   *  - Changing to a DIFFERENT passcode silently is REFUSED unless explicitly
   *    confirmed (`confirmPublishedMismatch: true`), preventing broken OTA verification
   *    against the unchanged GitHub manifest hash.
   */
  async setReleasePasscode(_auth: AuthContext, id: number, passcodeOrOptions: string | SetReleasePasscodeOptions) {
    const opts: SetReleasePasscodeOptions =
      typeof passcodeOrOptions === 'string' ? { passcode: passcodeOrOptions } : passcodeOrOptions || { passcode: '' };

    if (!opts.passcode?.trim()) throw new BadRequestException('passcode مطلوب');

    const release = await this.db.selectFrom('offline_releases').selectAll().where('id', '=', id).executeTakeFirst();

    if (!release) throw new NotFoundException('الإصدار غير موجود');

    const normalized = opts.passcode.trim();
    const hasExplicitBundle = isValidPasscodeHash(opts.passcodeHash) && isValidPasscodeSalt(opts.passcodeSalt);
    if (hasExplicitBundle) {
      const algo = (opts.passcodeAlgo || PASSCODE_ALGO_SCRYPT_V1).trim().toLowerCase();
      if (!isSupportedPasscodeAlgo(algo)) {
        throw new BadRequestException('خوارزمية البصمة غير مدعومة');
      }
      const matchesExplicit = verifyReleasePasscode(normalized, {
        passcodeHash: opts.passcodeHash,
        passcodeSalt: opts.passcodeSalt,
        passcodeAlgo: algo,
        requiresPasscode: true,
      });
      if (!matchesExplicit.ok) {
        throw new BadRequestException('كود التفعيل لا يطابق البصمة المشفرة المرفقة (passcodeHash)');
      }
      await this.db
        .updateTable('offline_releases')
        .set({
          passcode: normalized,
          passcode_hash: opts.passcodeHash!.trim().toLowerCase(),
          passcode_salt: opts.passcodeSalt!.trim().toLowerCase(),
          passcode_algo: PASSCODE_ALGO_SCRYPT_V1,
          requires_passcode: true,
        })
        .where('id', '=', id)
        .execute();

      return {
        ok: true,
        version: release.version,
        passcode: normalized,
        passcodeHash: opts.passcodeHash!.trim().toLowerCase(),
        passcodeSalt: opts.passcodeSalt!.trim().toLowerCase(),
        passcodeAlgo: PASSCODE_ALGO_SCRYPT_V1,
      };
    }

    const hasPublishedHash = Boolean(
      isValidPasscodeHash(release.passcode_hash) &&
      isValidPasscodeSalt(release.passcode_salt) &&
      isApprovedPatchUrl(release.patch_url),
    );

    if (hasPublishedHash) {
      // Check whether the entered code matches the already-published GitHub hash.
      const matchesPublished = verifyReleasePasscode(normalized, {
        passcodeHash: release.passcode_hash,
        passcodeSalt: release.passcode_salt,
        passcodeAlgo: release.passcode_algo || PASSCODE_ALGO_SCRYPT_V1,
        requiresPasscode: true,
      });

      if (matchesPublished.ok) {
        await this.db.updateTable('offline_releases').set({ passcode: normalized }).where('id', '=', id).execute();

        return {
          ok: true,
          version: release.version,
          passcode: normalized,
          passcodeHash: release.passcode_hash,
          passcodeSalt: release.passcode_salt,
          passcodeAlgo: release.passcode_algo || PASSCODE_ALGO_SCRYPT_V1,
          matchedPublishedHash: true,
        };
      }

      if (!opts.confirmPublishedMismatch) {
        throw new BadRequestException(
          'هذا الإصدار منشور بالفعل ببصمة مشفرة على GitHub. تعديل الكود هنا وحده سيؤدي لفشل التحقق عند العملاء لأن البصمة المنشورة على GitHub لن تتطابق. أدخل الكود الأصلي المطابق للإصدار أو أعد نشر الإصدار لتحديث البصمة.',
        );
      }
    }

    // Draft/local release OR explicitly confirmed override: recompute scrypt-v1 hash & salt atomically.
    const hashed = hashReleasePasscode(normalized);
    await this.db
      .updateTable('offline_releases')
      .set({
        passcode: normalized,
        passcode_hash: hashed.passcodeHash,
        passcode_salt: hashed.passcodeSalt,
        passcode_algo: hashed.passcodeAlgo,
        requires_passcode: true,
      })
      .where('id', '=', id)
      .execute();

    return {
      ok: true,
      version: release.version,
      passcode: normalized,
      passcodeHash: hashed.passcodeHash,
      passcodeSalt: hashed.passcodeSalt,
      passcodeAlgo: hashed.passcodeAlgo,
    };
  }

  async getReleasePasscodeByVersion(_auth: AuthContext, version: string) {
    if (!version?.trim()) throw new BadRequestException('version مطلوب');

    const release = await this.db
      .selectFrom('offline_releases')
      .selectAll()
      .where('version', '=', version.trim())
      .executeTakeFirst();

    if (release) {
      return {
        ok: true,
        version: release.version,
        passcode: release.passcode ?? null,
        passcodeHash: release.passcode_hash ?? null,
        passcodeSalt: release.passcode_salt ?? null,
        passcodeAlgo: release.passcode_algo ?? null,
        requiresPasscode: release.requires_passcode ?? true,
      };
    }

    // No row, no code: an unprovisioned version is handed nothing.
    return {
      ok: true,
      version: version.trim(),
      passcode: null,
      passcodeHash: null,
      passcodeSalt: null,
      passcodeAlgo: null,
      requiresPasscode: true,
    };
  }

  async createRelease(
    _auth: AuthContext,
    body: {
      version: string;
      changelog?: string;
      patchUrl: string;
      sha256?: string;
      passcode?: string;
      passcodeHash?: string;
      passcodeSalt?: string;
      passcodeAlgo?: string;
      requiresPasscode?: boolean;
    },
  ) {
    const {
      version,
      changelog,
      patchUrl,
      sha256,
      passcode,
      passcodeHash,
      passcodeSalt,
      passcodeAlgo,
      requiresPasscode,
    } = body;

    if (!version?.trim()) throw new BadRequestException('version مطلوب');
    if (!patchUrl?.trim()) throw new BadRequestException('patchUrl مطلوب');
    if (!isApprovedPatchUrl(patchUrl)) {
      throw new BadRequestException('patchUrl must be on the approved update channel');
    }
    const normalizedSha = normalizeReleaseSha256(sha256);
    if (!normalizedSha) {
      throw new BadRequestException('sha256 (64 hex) مطلوب لتثبيت الإصدار');
    }

    // Check for duplicate version
    const existing = await this.db
      .selectFrom('offline_releases')
      .select('id')
      .where('version', '=', version.trim())
      .executeTakeFirst();

    if (existing) {
      throw new ConflictException(`الإصدار ${version} موجود بالفعل`);
    }

    const effectiveRequiresPasscode = requiresPasscode ?? true;
    const assignedPasscode = effectiveRequiresPasscode ? passcode?.trim() || null : null;

    let finalHash: string | null = null;
    let finalSalt: string | null = null;
    let finalAlgo: string | null = null;

    if (effectiveRequiresPasscode) {
      const hasExplicitBundle = isValidPasscodeHash(passcodeHash) && isValidPasscodeSalt(passcodeSalt);
      if (hasExplicitBundle) {
        const algo = (passcodeAlgo || PASSCODE_ALGO_SCRYPT_V1).trim().toLowerCase();
        if (!isSupportedPasscodeAlgo(algo)) {
          throw new BadRequestException('خوارزمية البصمة غير مدعومة');
        }
        if (assignedPasscode) {
          const check = verifyReleasePasscode(assignedPasscode, {
            passcodeHash,
            passcodeSalt,
            passcodeAlgo: algo,
            requiresPasscode: true,
          });
          if (!check.ok) {
            throw new BadRequestException('كود التفعيل لا يطابق البصمة المشفرة المرفقة (passcodeHash)');
          }
        }
        finalHash = passcodeHash!.trim().toLowerCase();
        finalSalt = passcodeSalt!.trim().toLowerCase();
        finalAlgo = PASSCODE_ALGO_SCRYPT_V1;
      } else if (assignedPasscode) {
        const hashed = hashReleasePasscode(assignedPasscode);
        finalHash = hashed.passcodeHash;
        finalSalt = hashed.passcodeSalt;
        finalAlgo = hashed.passcodeAlgo;
      }
    }

    const inserted = await this.db
      .insertInto('offline_releases')
      .values({
        version: version.trim(),
        changelog: changelog?.trim() ?? '',
        patch_url: patchUrl.trim(),
        sha256: normalizedSha,
        is_active: false,
        passcode: assignedPasscode,
        requires_passcode: effectiveRequiresPasscode,
        ...(finalHash && finalSalt && finalAlgo
          ? {
              passcode_hash: finalHash,
              passcode_salt: finalSalt,
              passcode_algo: finalAlgo,
            }
          : {}),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return { ok: true, release: inserted };
  }

  async promoteRelease(auth: AuthContext, id: number) {
    const release = await this.db.selectFrom('offline_releases').selectAll().where('id', '=', id).executeTakeFirst();

    if (!release) throw new NotFoundException(`الإصدار غير موجود`);
    try {
      assertRegistryRelease(release);
    } catch (error: any) {
      throw new BadRequestException(error.message);
    }

    // Deactivate all other releases first
    await this.db.updateTable('offline_releases').set({ is_active: false }).where('id', '!=', id).execute();

    // Activate this one
    await this.db
      .updateTable('offline_releases')
      .set({
        is_active: true,
        promoted_by: auth.username ?? auth.role,
        promoted_at: new Date().toISOString(),
      })
      .where('id', '=', id)
      .execute();

    return { ok: true, message: `تم اعتماد الإصدار ${release.version} كنسخة مستقرة للعملاء` };
  }

  async deactivateRelease(_auth: AuthContext, id: number) {
    const release = await this.db
      .selectFrom('offline_releases')
      .select(['id', 'version'])
      .where('id', '=', id)
      .executeTakeFirst();

    if (!release) throw new NotFoundException(`الإصدار غير موجود`);

    await this.db.updateTable('offline_releases').set({ is_active: false }).where('id', '=', id).execute();

    return { ok: true, message: `تم إلغاء تفعيل الإصدار ${release.version}` };
  }
}
