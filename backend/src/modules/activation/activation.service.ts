import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createVerify, verify as cryptoVerify } from 'crypto';
import { execFileSync } from 'child_process';
import { Kysely, Transaction, sql } from '../../database/kysely';
import { KYSELY_DB } from '../../database/database.constants';
import { runWithoutTenantScope } from '../../core/tenant/tenant-scope.storage';
import { Database } from '../../database/database.types';
import { AppError } from '../../common/errors/app-error';
import {
  componentHashesPresent,
  countMatchingComponents,
  getMachineFingerprint,
  minimumRequiredComponentMatches,
  type MachineComponentHashes,
} from './utils/machine-fingerprint';
import {
  healPersistedLicenseMirrors,
  readPersistedLicenseCandidates,
  readPersistedMonotonicMs,
  writePersistedLicenseCode,
  writePersistedMonotonicIso,
} from './utils/license-file-store';
import { EMBEDDED_ACTIVATION_PUBLIC_KEY } from './activation-public-key';
import { ActivateAppDto } from './dto/activate-app.dto';
import { InitializeAppDto } from './dto/initialize-app.dto';
import { createPasswordRecord } from '../../core/auth/utils/password-hasher';
import { assertStrongPassword } from '../../core/auth/utils/password-policy';
import { SUPER_ADMIN_PERMISSIONS } from '../../core/auth/constants/super-admin-permissions';
import { verticalPermissionsForActivity } from '../../core/auth/constants/vertical-permissions';
import { formatBranchStockLocationName } from '../../common/utils/branch-stock.util';
import { isPlatformTenantId } from '../../core/auth/utils/tenant-boundary';
import { AccountingIntegrityPort } from '../../common/utils/accounting-integrity.port';
import { AuthCacheService } from '../../core/auth/services/auth-cache.service';
import { isDesktopRuntimeMode } from '../../config/app-mode';
import { resolveTenantPackage } from '../../core/tenant-transfer/backup-bundle';
import {
  importTenantPackage,
  previewTenantPackage,
  TenantPackageError,
} from '../../core/tenant-transfer/tenant-package';

interface LicensePayload {
  machineId: string;
  machineHash?: string;
  componentHashes?: Partial<MachineComponentHashes>;
  customerName: string;
  issuedAt: string;
  expiresAt?: string | null;
  mode?: 'desktop' | 'server';
  plan?: string | null;
  features?: string[];
  maxBranches?: number | null;
  maxDevices?: number | null;
}

interface ActivationRecord {
  machineHash: string;
  machineId: string;
  customerName: string | null;
  activatedAt: string;
  expiresAt: string | null;
  mode: 'desktop' | 'server';
  signature: string;
  // Signed payload kept verbatim so every boot/guard check re-verifies the
  // signature instead of trusting a stored 'activated' flag.
  payloadBase64?: string;
  plan?: string | null;
  features?: string[];
  maxBranches?: number | null;
  maxDevices?: number | null;
  monotonicLastSeenAt?: string | null;
}

const MONOTONIC_SETTING_KEY = 'activation.monotonicLastSeenAt';
const LEGACY_ORIGIN_SETTING_KEY = 'activation.legacyOrigin';
const LEGACY_GRACE_STARTED_KEY = 'activation.legacyGraceStartedAt';
const CLOCK_ROLLBACK_TOLERANCE_MS = 24 * 60 * 60 * 1000;
const LEGACY_GRACE_DURATION_MS = 14 * 24 * 60 * 60 * 1000;
const REQUEST_GUARD_CACHE_TTL_MS = 60 * 1000;
const SIGNED_CODE_REGEX = /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/;

export type ActivationMode = 'licensed' | 'legacy_exempt' | 'legacy_grace' | 'unenforced' | 'required';

interface LegacyOriginRecord {
  version: number;
  componentHashes: MachineComponentHashes;
  stampedAt: string;
}

type DbOrTx = Kysely<Database> | Transaction<Database>;
type PortableScope = { tenantId: string; accountId: string };

@Injectable()
export class ActivationService implements OnModuleInit {
  private requestAllowanceCache: { allowed: boolean; checkedAt: number } | null = null;

  /**
   * Verify the stored license at every boot (signature + live HWID + monotonic clock).
   * For existing pre-enforcement desktop installations receiving OTA updates, silently
   * stamps `activation.legacyOrigin` once (without locking them out) so future copies
   * to another PC are detected.
   */
  async onModuleInit(): Promise<void> {
    if (this.isCloudSaasMode) return;
    try {
      if (!this.activationEnforced) {
        if (this.deploymentMode === 'desktop' && isDesktopRuntimeMode(this.appMode)) {
          await this.stampLegacyOriginSilentlyIfNeeded();
        }
        return;
      }
      const status = await this.getStatus();
      if (!status.activated) {
        this.logger.warn('Desktop activation check failed at boot; login and API routes stay blocked until activated.');
      }
    } catch (error) {
      // Tables may not exist before first migration; the runtime guards re-check.
      this.logger.warn(`Desktop activation boot check deferred: ${(error as Error)?.message || error}`);
    }
  }

  private readonly logger = new Logger(ActivationService.name);
  private readonly columnExistsCache = new Map<string, boolean>();

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly configService: ConfigService,
    @Optional() private readonly accountingIntegrity?: AccountingIntegrityPort,
    @Optional() private readonly authCache?: AuthCacheService,
  ) {}

  private get deploymentMode(): 'desktop' | 'server' {
    return this.configService.get<'desktop' | 'server'>('LICENSE_MODE') || 'desktop';
  }

  private get appMode(): string {
    return String(this.configService.get<string>('APP_MODE') || '')
      .trim()
      .toUpperCase();
  }

  private get isCloudSaasMode(): boolean {
    return this.appMode === 'CLOUD_SAAS';
  }

  private get activationEnforced(): boolean {
    return this.deploymentMode === 'desktop' && this.configService.get<boolean>('ACTIVATION_ENFORCED') === true;
  }

  isEnforcedDesktopRuntime(): boolean {
    return !this.isCloudSaasMode && this.activationEnforced;
  }

  private licenseMirrorsHealed = false;

  private isMachineLicenseStoreEnabled(): boolean {
    if (String(process.env.ZS_LICENSE_FILE || process.env.ZS_LICENSE_DIR || '').trim()) return true;
    return process.env.NODE_ENV !== 'test' && !process.env.VITEST;
  }

  private isLegacyPreEnforcementFlagActive(): boolean {
    const flag =
      this.configService.get<string | boolean>('ZS_LEGACY_PRE_ENFORCEMENT_DB') ??
      process.env.ZS_LEGACY_PRE_ENFORCEMENT_DB;
    return (
      flag === true ||
      String(flag || '')
        .trim()
        .toLowerCase() === 'true'
    );
  }

  private invalidateRequestAllowanceCache(): void {
    this.requestAllowanceCache = null;
  }

  private async stampLegacyOriginSilentlyIfNeeded(): Promise<void> {
    const users = await this.getUserCount();
    if (users <= 0) return;
    const existingLicense = await this.readActivationRecord();
    if (existingLicense) return;
    const existingOrigin = await this.getSetting(LEGACY_ORIGIN_SETTING_KEY);
    if (existingOrigin) return;
    const machine = getMachineFingerprint();
    if (componentHashesPresent(machine.componentHashes) < 2) return;
    const record: LegacyOriginRecord = {
      version: 1,
      componentHashes: machine.componentHashes,
      stampedAt: new Date().toISOString(),
    };
    await this.setSetting(LEGACY_ORIGIN_SETTING_KEY, JSON.stringify(record)).catch(() => undefined);
  }

  private async readLegacyOriginRecord(): Promise<LegacyOriginRecord | null> {
    const raw = await this.getSetting(LEGACY_ORIGIN_SETTING_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as LegacyOriginRecord;
      if (parsed && parsed.componentHashes && typeof parsed.componentHashes === 'object') {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  private getPortableScope(): PortableScope {
    const tenantId =
      String(
        process.env.TENANT_ID ||
          this.configService.get<string>('TENANT_ID') ||
          process.env.PLATFORM_TENANT_ID ||
          this.configService.get<string>('PLATFORM_TENANT_ID') ||
          'local-tenant',
      ).trim() || 'local-tenant';
    const accountId =
      String(process.env.ACCOUNT_ID || this.configService.get<string>('ACCOUNT_ID') || tenantId).trim() || tenantId;

    return { tenantId, accountId };
  }

  private async columnExists(table: string, column: string, executor: DbOrTx = this.db): Promise<boolean> {
    const cacheKey = `${table}.${column}`;
    const cached = this.columnExistsCache.get(cacheKey);
    if (cached != null) return cached;

    const result = await sql<{ exists: boolean }>`
      select exists (
        select 1
        from information_schema.columns
        where table_schema = current_schema()
          and table_name = ${table}
          and column_name = ${column}
      ) as exists
    `.execute(executor);

    const exists = Boolean(result.rows[0]?.exists);
    this.columnExistsCache.set(cacheKey, exists);
    return exists;
  }

  private sanitizeError(error: unknown): Record<string, unknown> {
    const candidate = (error ?? {}) as Record<string, unknown>;
    const stack = typeof candidate.stack === 'string' ? candidate.stack : '';
    return {
      name: typeof candidate.name === 'string' ? candidate.name : 'Error',
      message: typeof candidate.message === 'string' ? candidate.message : 'Unknown error',
      code: typeof candidate.code === 'string' ? candidate.code : undefined,
      constraint: typeof candidate.constraint === 'string' ? candidate.constraint : undefined,
      table: typeof candidate.table === 'string' ? candidate.table : undefined,
      column: typeof candidate.column === 'string' ? candidate.column : undefined,
      stackFirstLine: stack ? stack.split('\n')[0]?.trim() : undefined,
    };
  }

  private async getSetting(key: string, executor: DbOrTx = this.db): Promise<string | null> {
    const settingsScoped = await this.columnExists('settings', 'tenant_id', executor);
    let query = executor.selectFrom('settings').select(['value']).where('key', '=', key);
    if (settingsScoped) {
      const scope = this.getPortableScope();
      query = query.where('tenant_id' as never, '=', scope.tenantId as never);
    }
    const row = await query.executeTakeFirst();
    return row?.value ?? null;
  }

  private async setSetting(key: string, value: string, executor: DbOrTx = this.db): Promise<void> {
    const settingsScoped = await this.columnExists('settings', 'tenant_id', executor);
    if (!settingsScoped) {
      await executor
        .insertInto('settings')
        .values({ key, value })
        .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
        .execute();
      return;
    }

    const scope = this.getPortableScope();
    const settingsHaveAccountId = await this.columnExists('settings', 'account_id', executor);
    const insertValues: Record<string, unknown> = {
      key,
      value,
      tenant_id: scope.tenantId,
    };
    if (settingsHaveAccountId) insertValues.account_id = scope.accountId;

    const updateValues: Record<string, unknown> = { value };
    if (settingsHaveAccountId) updateValues.account_id = scope.accountId;

    await executor
      .insertInto('settings')
      .values(insertValues as any)
      .onConflict((oc) => oc.columns(['tenant_id', 'key'] as never).doUpdateSet(updateValues))
      .execute();
  }

  private async getUserCount(executor: DbOrTx = this.db): Promise<number> {
    const row = await runWithoutTenantScope('activation:portable-user-count', () =>
      executor
        .selectFrom('users')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .executeTakeFirstOrThrow(),
    );
    return Number(row.count || 0);
  }

  private parseActivationRecord(value: string | null): ActivationRecord | null {
    if (!value) return null;
    try {
      return JSON.parse(value) as ActivationRecord;
    } catch {
      return null;
    }
  }

  private async readActivationRecord(): Promise<ActivationRecord | null> {
    const dbRecord = this.parseActivationRecord(await this.getSetting('activation.license'));
    if (dbRecord && dbRecord.payloadBase64) {
      if (
        !this.licenseMirrorsHealed &&
        dbRecord.signature &&
        this.isMachineLicenseStoreEnabled() &&
        this.verifyStoredRecord(dbRecord, Date.now())
      ) {
        this.licenseMirrorsHealed = true;
        healPersistedLicenseMirrors(`${dbRecord.payloadBase64}.${dbRecord.signature}`);
      }
      return dbRecord;
    }
    if (!this.isMachineLicenseStoreEnabled()) {
      return dbRecord;
    }
    for (const candidate of readPersistedLicenseCandidates()) {
      try {
        const verified = this.verifyCode(candidate.code);
        await this.setSetting('activation.license', JSON.stringify(verified)).catch(() => undefined);
        healPersistedLicenseMirrors(candidate.code);
        this.licenseMirrorsHealed = true;
        return verified;
      } catch {
        // Try next surviving license mirror (e.g., if one copy is stale or corrupted).
      }
    }
    return dbRecord;
  }

  private resolvePublicKey(): string {
    return (
      (this.configService.get<string>('ACTIVATION_PUBLIC_KEY') || '').trim() || EMBEDDED_ACTIVATION_PUBLIC_KEY.trim()
    );
  }

  private verifySignature(payloadBase64: string, signatureBase64: string): boolean {
    const publicKey = this.resolvePublicKey();
    if (!publicKey) return false;
    const signature = Buffer.from(signatureBase64, 'base64url');
    try {
      const verify = createVerify('RSA-SHA256');
      verify.update(payloadBase64);
      verify.end();
      if (verify.verify(publicKey, signature)) return true;
    } catch {
      // Not an RSA key/signature; fall through to Ed25519.
    }
    try {
      return cryptoVerify(null, Buffer.from(payloadBase64, 'utf8'), publicKey, signature);
    } catch {
      return false;
    }
  }

  private machineMatchesPayload(payload: LicensePayload): boolean {
    const machine = getMachineFingerprint();
    // 2-of-3 live components (MachineGuid / Board-BIOS / Fixed Disk).
    // Supports both full 64-hex hashes and compact 16-hex hashes from ZSR1 request codes.
    const required = minimumRequiredComponentMatches(payload.componentHashes);
    if (required >= 2) {
      return countMatchingComponents(payload.componentHashes, machine.componentHashes) >= required;
    }
    // Legacy licenses: exact machine id + fingerprint hash.
    const machineMatches = payload.machineId === machine.machineId;
    const hashMatches = !payload.machineHash || payload.machineHash === machine.fingerprintHash;
    return machineMatches && hashMatches;
  }

  private verifyCode(activationCode: string): ActivationRecord {
    const [payloadBase64, signatureBase64] = String(activationCode || '')
      .trim()
      .split('.');
    if (!payloadBase64 || !signatureBase64) throw new BadRequestException('كود التفعيل غير صالح.');
    if (!this.resolvePublicKey()) throw new BadRequestException('المفتاح العام للتفعيل غير مضبوط.');
    if (!this.verifySignature(payloadBase64, signatureBase64)) {
      throw new BadRequestException('تعذر التحقق من كود التفعيل.');
    }
    const payload = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf8')) as LicensePayload;
    const machine = getMachineFingerprint();
    if (!this.machineMatchesPayload(payload)) {
      throw new ForbiddenException('كود التفعيل لا يخص هذا الجهاز او تم تغيير بصمة ويندوز او الجهاز.');
    }
    return {
      machineHash: payload.machineHash || machine.fingerprintHash,
      machineId: machine.machineId,
      customerName: payload.customerName || null,
      activatedAt: new Date().toISOString(),
      expiresAt: payload.expiresAt || null,
      mode: payload.mode === 'server' ? 'server' : 'desktop',
      signature: signatureBase64,
      payloadBase64,
      plan: payload.plan || null,
      features: Array.isArray(payload.features) ? payload.features.map(String) : [],
      maxBranches: typeof payload.maxBranches === 'number' ? payload.maxBranches : null,
      maxDevices: typeof payload.maxDevices === 'number' ? payload.maxDevices : null,
      monotonicLastSeenAt: new Date().toISOString(),
    };
  }

  /**
   * Re-verify the stored license on every boot/guard check: signature, live
   * HWID (2-of-3), expiry against monotonic time. A tampered settings row or
   * a rolled-back clock must not resurrect an expired/moved license.
   */
  private verifyStoredRecord(record: ActivationRecord | null, effectiveNowMs: number): boolean {
    if (!record) return false;
    if (record.expiresAt && new Date(record.expiresAt).getTime() < effectiveNowMs) return false;
    if (record.payloadBase64) {
      if (!this.verifySignature(record.payloadBase64, record.signature)) return false;
      try {
        const payload = JSON.parse(Buffer.from(record.payloadBase64, 'base64url').toString('utf8')) as LicensePayload;
        return this.machineMatchesPayload(payload);
      } catch {
        return false;
      }
    }
    // Unsigned legacy record (no signed payload): closed. The machine
    // id is exposed by the status endpoint, so a planted settings row
    // naming it must never activate the install; the operator
    // re-activates with a signed code instead.
    return false;
  }

  private readRegistryMonotonic(): number {
    if (process.platform !== 'win32') return 0;
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\ZSystems\\Activation', '/v', 'monotonicLastSeenAt'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1500,
      });
      const match = out.match(/monotonicLastSeenAt\s+REG_SZ\s+(\S+)/i);
      const parsed = match ? Date.parse(match[1]) : NaN;
      return Number.isFinite(parsed) ? parsed : 0;
    } catch {
      return 0;
    }
  }

  private writeRegistryMonotonic(iso: string): void {
    if (process.platform !== 'win32') return;
    try {
      execFileSync(
        'reg',
        ['add', 'HKCU\\Software\\ZSystems\\Activation', '/v', 'monotonicLastSeenAt', '/t', 'REG_SZ', '/d', iso, '/f'],
        { stdio: 'ignore', timeout: 1500 },
      );
    } catch {
      // Registry mirror is best-effort; the DB setting is the primary store.
    }
  }

  /** Monotonic last-seen across DB + Windows Registry + machine file; advances when due. */
  private async resolveMonotonicNow(
    record: ActivationRecord | null,
  ): Promise<{ effectiveNowMs: number; clockRolledBack: boolean }> {
    const nowMs = Date.now();
    const storedDb = Date.parse((await this.getSetting(MONOTONIC_SETTING_KEY).catch(() => null)) || '');
    const storedRecord = Date.parse(record?.monotonicLastSeenAt || '');
    const storedFile = this.isMachineLicenseStoreEnabled() ? readPersistedMonotonicMs() : 0;
    const monotonicMs = Math.max(
      Number.isFinite(storedDb) ? storedDb : 0,
      Number.isFinite(storedRecord) ? storedRecord : 0,
      this.readRegistryMonotonic(),
      storedFile,
    );
    const clockRolledBack = monotonicMs > 0 && nowMs < monotonicMs - CLOCK_ROLLBACK_TOLERANCE_MS;
    if (nowMs > monotonicMs + 60_000) {
      const iso = new Date(nowMs).toISOString();
      await this.setSetting(MONOTONIC_SETTING_KEY, iso).catch(() => undefined);
      this.writeRegistryMonotonic(iso);
      if (this.isMachineLicenseStoreEnabled()) {
        writePersistedMonotonicIso(iso);
      }
    }
    return { effectiveNowMs: Math.max(nowMs, monotonicMs), clockRolledBack };
  }

  private async evaluateLegacyExemption(
    users: number,
    machine: ReturnType<typeof getMachineFingerprint>,
  ): Promise<{
    mode: ActivationMode | null;
    graceDaysRemaining: number | null;
    graceEndsAt: string | null;
  }> {
    if (!this.isLegacyPreEnforcementFlagActive() || users <= 0) {
      return { mode: null, graceDaysRemaining: null, graceEndsAt: null };
    }

    const legacyOrigin = await this.readLegacyOriginRecord();
    if (legacyOrigin) {
      const required = minimumRequiredComponentMatches(legacyOrigin.componentHashes);
      const matches = countMatchingComponents(legacyOrigin.componentHashes, machine.componentHashes);
      if (required >= 2 && matches >= required) {
        return { mode: 'legacy_exempt', graceDaysRemaining: null, graceEndsAt: null };
      }
      // Legacy DB was copied to a different computer after OTA binding: enforce activation immediately.
      return { mode: null, graceDaysRemaining: null, graceEndsAt: null };
    }

    // Legacy pre-enforcement DB that never went through OTA: grant a one-time 14-day non-blocking
    // grace window so the shop is never locked out mid-shift while upgrading to a free Ed25519 key.
    let graceStartedIso = await this.getSetting(LEGACY_GRACE_STARTED_KEY);
    if (!graceStartedIso || !Number.isFinite(Date.parse(graceStartedIso))) {
      graceStartedIso = new Date().toISOString();
      await this.setSetting(LEGACY_GRACE_STARTED_KEY, graceStartedIso).catch(() => undefined);
    }
    const graceStartedMs = Date.parse(graceStartedIso);
    const graceEndsMs = graceStartedMs + LEGACY_GRACE_DURATION_MS;
    const { effectiveNowMs } = await this.resolveMonotonicNow(null);
    if (effectiveNowMs < graceEndsMs) {
      const remainingMs = Math.max(0, graceEndsMs - effectiveNowMs);
      const graceDaysRemaining = Math.max(1, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));
      return {
        mode: 'legacy_grace',
        graceDaysRemaining,
        graceEndsAt: new Date(graceEndsMs).toISOString(),
      };
    }
    return { mode: null, graceDaysRemaining: 0, graceEndsAt: new Date(graceEndsMs).toISOString() };
  }

  async getStatus() {
    if (this.isCloudSaasMode) {
      return {
        deploymentMode: this.deploymentMode,
        activationRequired: false,
        activated: true,
        setupRequired: false,
        machineId: null,
        requestCode: null,
        componentCount: 0,
        activationMode: 'unenforced' as ActivationMode,
        graceDaysRemaining: null as number | null,
        graceEndsAt: null as string | null,
        customerName: null,
        activatedAt: null,
        expiresAt: null,
        plan: null,
        features: [] as string[],
        maxBranches: null,
        maxDevices: null,
        clockRolledBack: false,
      };
    }

    const machine = getMachineFingerprint();
    const record = await this.readActivationRecord();
    const users = await this.getUserCount();
    const isTimeLimited = Boolean(record?.expiresAt);
    const monotonic =
      this.activationEnforced && isTimeLimited
        ? await this.resolveMonotonicNow(record)
        : { effectiveNowMs: Date.now(), clockRolledBack: false };
    // Perpetual licenses (expiresAt === null) never lock out on clock drift/dead CMOS battery.
    const effectiveClockRolledBack = isTimeLimited && monotonic.clockRolledBack;
    const licenseValid =
      !!record && !effectiveClockRolledBack && this.verifyStoredRecord(record, monotonic.effectiveNowMs);

    let activationMode: ActivationMode = 'required';
    let graceDaysRemaining: number | null = null;
    let graceEndsAt: string | null = null;
    let activated = false;

    if (!this.activationEnforced) {
      activationMode = licenseValid ? 'licensed' : 'unenforced';
      activated = true;
    } else if (licenseValid) {
      activationMode = 'licensed';
      activated = true;
    } else {
      const legacy = await this.evaluateLegacyExemption(users, machine);
      graceDaysRemaining = legacy.graceDaysRemaining;
      graceEndsAt = legacy.graceEndsAt;
      if (legacy.mode === 'legacy_exempt' || legacy.mode === 'legacy_grace') {
        activationMode = legacy.mode;
        activated = true;
      } else {
        activationMode = 'required';
        activated = false;
      }
    }

    return {
      deploymentMode: this.deploymentMode,
      activationRequired: this.activationEnforced,
      activated,
      setupRequired: activated && users === 0,
      machineId: machine.machineId,
      requestCode: machine.requestCode,
      componentCount: componentHashesPresent(machine.componentHashes),
      activationMode,
      graceDaysRemaining,
      graceEndsAt,
      customerName: record?.customerName || null,
      activatedAt: record?.activatedAt || null,
      expiresAt: record?.expiresAt || null,
      plan: record?.plan || null,
      features: record?.features || [],
      maxBranches: record?.maxBranches ?? null,
      maxDevices: record?.maxDevices ?? null,
      clockRolledBack: effectiveClockRolledBack,
    };
  }

  async activate(dto: ActivateAppDto) {
    if (this.isCloudSaasMode) {
      throw new ForbiddenException('Activation endpoints are disabled in CLOUD_SAAS mode.');
    }
    const trimmedCode = String(dto.activationCode || '').trim();
    if (!this.activationEnforced && !SIGNED_CODE_REGEX.test(trimmedCode)) {
      return { ok: true, ...(await this.getStatus()) };
    }
    const record = this.verifyCode(trimmedCode);
    await this.setSetting('activation.license', JSON.stringify(record));
    if (this.isMachineLicenseStoreEnabled()) {
      writePersistedLicenseCode(trimmedCode);
    }
    this.invalidateRequestAllowanceCache();
    return { ok: true, ...(await this.getStatus()) };
  }

  async initialize(dto: InitializeAppDto) {
    if (this.isCloudSaasMode) {
      throw new ForbiddenException('Legacy activation initialize is disabled in CLOUD_SAAS mode.');
    }
    const status = await this.getStatus();
    if (status.activationRequired && !status.activated) {
      throw new ForbiddenException('فعل البرنامج اولا قبل التهيئة.');
    }
    const userCount = await this.getUserCount();
    if (userCount > 0) throw new ForbiddenException('تمت التهيئة الاولى مسبقا.');

    // The first portable user is an admin/super_admin account, so the
    // admin minimum (12) applies to both platform and tenant scopes.
    assertStrongPassword(dto.adminPassword, { role: 'admin' });
    const passwordRecord = await createPasswordRecord(dto.adminPassword);
    const scope = this.getPortableScope();

    try {
      await this.db.transaction().execute(async (trx) => {
        if ((await this.getUserCount(trx)) > 0) {
          throw new ForbiddenException('تمت التهيئة الاولى مسبقا.');
        }

        await this.setSetting('storeName', dto.storeName.trim(), trx);
        await this.setSetting('uiLanguage', dto.uiLanguage?.trim().toLowerCase() === 'en' ? 'en' : 'ar', trx);
        if (dto.theme?.trim()) await this.setSetting('theme', dto.theme.trim(), trx);

        if (dto.businessIndustry?.trim()) {
          const normalizedIndustry = dto.businessIndustry.trim();
          await this.setSetting('businessIndustry', JSON.stringify(normalizedIndustry), trx);
          await this.setSetting('activityType', JSON.stringify(normalizedIndustry), trx);
          await this.setSetting('onboardingCompleted', JSON.stringify(true), trx);

          const tenantsHasActivity = await this.columnExists('tenants', 'activity_type', trx);
          if (tenantsHasActivity) {
            await trx
              .updateTable('tenants')
              .set({ activity_type: normalizedIndustry })
              .where('id', '=', scope.tenantId)
              .execute()
              .catch(() => undefined);
          }
        }

        if (dto.initialSettings && typeof dto.initialSettings === 'object') {
          for (const [key, val] of Object.entries(dto.initialSettings)) {
            if (key === 'storeName' || key === 'uiLanguage' || key === 'theme') continue;
            await this.setSetting(key, JSON.stringify(val), trx);
          }
        }

        const now = new Date();

        const branchesScoped = await this.columnExists('branches', 'tenant_id', trx);
        const branchesHaveAccountId = branchesScoped && (await this.columnExists('branches', 'account_id', trx));
        const branchName = dto.branchName?.trim() || 'الفرع الرئيسي';
        const branchValues: Record<string, unknown> = {
          name: branchName,
          code: dto.branchCode?.trim() || '',
          sales_stock_mode: 'single_location',
          allow_external_sales_stock: false,
          is_active: true,
          created_at: now,
          updated_at: now,
        };
        if (branchesScoped) branchValues.tenant_id = scope.tenantId;
        if (branchesHaveAccountId) branchValues.account_id = scope.accountId;

        const branch = await trx
          .insertInto('branches')
          .values(branchValues as any)
          .returning(['id'])
          .executeTakeFirstOrThrow();

        const rawLocName = dto.locationName?.trim();
        const locationName =
          !rawLocName || rawLocName === 'المخزن الرئيسي' || rawLocName === 'المستودع الرئيسي'
            ? formatBranchStockLocationName(branchName)
            : rawLocName;

        const locationsScoped = await this.columnExists('stock_locations', 'tenant_id', trx);
        const locationsHaveAccountId =
          locationsScoped && (await this.columnExists('stock_locations', 'account_id', trx));
        const locationValues: Record<string, unknown> = {
          branch_id: Number(branch.id),
          name: locationName,
          code: dto.locationCode?.trim() || '',
          location_type: 'branch_stock',
          is_active: true,
        };
        if (locationsScoped) locationValues.tenant_id = scope.tenantId;
        if (locationsHaveAccountId) locationValues.account_id = scope.accountId;

        const location = await trx
          .insertInto('stock_locations')
          .values(locationValues as any)
          .returning(['id'])
          .executeTakeFirstOrThrow();

        const usersScoped = await this.columnExists('users', 'tenant_id', trx);
        const usersHaveAccountId = usersScoped && (await this.columnExists('users', 'account_id', trx));
        const isPlatform = isPlatformTenantId(scope.tenantId);
        const userValues: Record<string, unknown> = {
          username: dto.adminUsername.trim(),
          password_hash: passwordRecord.hash,
          password_salt: passwordRecord.salt,
          role: isPlatform ? 'super_admin' : 'admin',
          is_active: true,
          permissions_json: JSON.stringify([
            ...new Set([...SUPER_ADMIN_PERMISSIONS, ...verticalPermissionsForActivity(dto.businessIndustry)]),
          ]),
          default_branch_id: Number(branch.id),
          display_name: dto.adminDisplayName.trim(),
          failed_login_count: 0,
          locked_until: null,
          last_login_at: null,
          must_change_password: false,
        };
        if (usersScoped) userValues.tenant_id = scope.tenantId;
        if (usersHaveAccountId) userValues.account_id = scope.accountId;

        const user = await trx
          .insertInto('users')
          .values(userValues as any)
          .returning(['id'])
          .executeTakeFirstOrThrow();

        const userBranchesScoped = await this.columnExists('user_branches', 'tenant_id', trx);
        const userBranchesHaveAccountId =
          userBranchesScoped && (await this.columnExists('user_branches', 'account_id', trx));
        const userBranchValues: Record<string, unknown> = {
          user_id: Number(user.id),
          branch_id: Number(branch.id),
        };
        if (userBranchesScoped) userBranchValues.tenant_id = scope.tenantId;
        if (userBranchesHaveAccountId) userBranchValues.account_id = scope.accountId;

        await trx
          .insertInto('user_branches')
          .values(userBranchValues as any)
          .onConflict((oc) => oc.columns(['user_id', 'branch_id'] as never).doNothing())
          .execute();

        await trx
          .updateTable('branches')
          .set({ default_stock_location_id: Number(location.id) })
          .where('id', '=', branch.id)
          .execute();

        await this.setSetting('activation.initializedAt', now.toISOString(), trx);
        await this.setSetting('activation.primaryBranchId', String(branch.id), trx);
        await this.setSetting('activation.primaryLocationId', String(location.id), trx);
        await this.setSetting('primaryBranchId', JSON.stringify(String(branch.id)), trx);
        await this.setSetting('primaryLocationId', JSON.stringify(String(location.id)), trx);
        await this.setSetting('defaultStockLocationId', JSON.stringify(String(location.id)), trx);
        await this.setSetting('currentLocationId', JSON.stringify(String(location.id)), trx);

        // Seed default application settings
        await this.setSetting('paperSize', JSON.stringify('receipt'), trx);
        await this.setSetting('dateFormat', JSON.stringify('dd/MM/yyyy'), trx);
        await this.setSetting('timeFormat', JSON.stringify('12h'), trx);
        await this.setSetting('currency', JSON.stringify('EGP'), trx);
        await this.setSetting('timezone', JSON.stringify('Africa/Cairo'), trx);
        await this.setSetting('defaultPosMode', JSON.stringify('touch'), trx);
        await this.setSetting('taxRate', JSON.stringify(0), trx);
        await this.setSetting('taxMode', JSON.stringify('exclusive'), trx);
        await this.setSetting('taxNumber', JSON.stringify(''), trx);
      });
    } catch (error) {
      this.logger.error(
        '[activation-initialize] portable setup failed',
        JSON.stringify({ scope, error: this.sanitizeError(error) }),
      );

      if (error instanceof ForbiddenException || error instanceof BadRequestException || error instanceof AppError) {
        throw error;
      }

      throw new AppError(
        'تعذر اكمال التهيئة الاولى. تاكد من اكتمال تجهيز قاعدة البيانات المحلية ثم حاول مرة اخرى.',
        'ACTIVATION_INITIALIZE_FAILED',
        400,
      );
    }

    return { ok: true, ...(await this.getStatus()) };
  }

  async assertLoginAllowed(): Promise<void> {
    const status = await this.getStatus();
    if (status.activationRequired && !status.activated) {
      throw new UnauthorizedException('فعل البرنامج اولا قبل تسجيل الدخول.');
    }
  }

  async assertRequestAllowed(): Promise<void> {
    if (!this.isEnforcedDesktopRuntime()) return;
    const now = Date.now();
    if (this.requestAllowanceCache && now - this.requestAllowanceCache.checkedAt < REQUEST_GUARD_CACHE_TTL_MS) {
      if (!this.requestAllowanceCache.allowed) {
        throw new UnauthorizedException('ACTIVATION_REQUIRED: فعّل البرنامج أولاً قبل استخدام النظام.');
      }
      return;
    }
    const status = await this.getStatus();
    const allowed = !status.activationRequired || status.activated;
    this.requestAllowanceCache = { allowed, checkedAt: now };
    if (!allowed) {
      throw new UnauthorizedException('ACTIVATION_REQUIRED: فعّل البرنامج أولاً قبل استخدام النظام.');
    }
  }

  private async assertEligibleForFirstRunImport(): Promise<PortableScope> {
    if (this.isCloudSaasMode || (this.appMode && !isDesktopRuntimeMode(this.appMode))) {
      throw new ForbiddenException('استيراد حزمة البيانات أثناء التهيئة الأولى متاح فقط في النسخة المكتبية/الأوفلاين.');
    }
    const status = await this.getStatus();
    if (status.activationRequired && !status.activated) {
      throw new ForbiddenException('فعّل البرنامج أولاً قبل استيراد حزمة البيانات.');
    }
    const userCount = await this.getUserCount();
    if (userCount > 0) {
      throw new ForbiddenException('تمت التهيئة الأولى مسبقاً؛ استخدم شاشة نقل البيانات من الإعدادات بعد تسجيل الدخول.');
    }
    return this.getPortableScope();
  }

  private unwrapFirstRunPackage(file: Buffer, options: { passphrase?: string; pick?: string }): Buffer {
    try {
      return resolveTenantPackage(file, options).packageBuffer;
    } catch (error: any) {
      if (Array.isArray(error?.bundleTenants)) {
        throw new AppError('الملف يحتوي أكثر من منشأة: اختر المنشأة المطلوبة', 'TENANT_PICK_REQUIRED', 409, {
          tenants: error.bundleTenants.map((t: any) => ({
            tenantId: t.tenantId,
            slug: t.slug,
            businessName: t.businessName,
            rows: t.rows,
          })),
        });
      }
      const message = String(error?.message || '');
      if (/passphrase/i.test(message) || error?.code === 'BACKUP_PASSPHRASE') {
        throw new AppError(
          /Wrong/i.test(message) ? 'كلمة سر الحزمة غير صحيحة' : 'الحزمة مشفرة: أدخل كلمة سر فك التشفير',
          'BACKUP_PASSPHRASE',
          400,
        );
      }
      throw new AppError('الملف ليس حزمة بيانات (.zsbak) صالحة', 'PACKAGE_INVALID', 400);
    }
  }

  async previewFirstRunPackage(file: Buffer, options: { passphrase?: string; pick?: string }) {
    const scope = await this.assertEligibleForFirstRunImport();
    const packageBuffer = this.unwrapFirstRunPackage(file, options);
    try {
      const preview = await previewTenantPackage(this.db as unknown as Kysely<any>, packageBuffer, {
        tenantId: scope.tenantId,
        mode: 'desktop',
        allowTenantMismatch: true,
      });
      return { ok: true, preview };
    } catch (error) {
      if (error instanceof TenantPackageError) {
        throw new AppError(error.message, `TENANT_${error.code}`, 400, {
          detail: error.message,
          ...(error.details ?? {}),
        });
      }
      throw error;
    }
  }

  async importFirstRunPackage(file: Buffer, options: { confirmation?: string; passphrase?: string; pick?: string }) {
    const scope = await this.assertEligibleForFirstRunImport();
    if (String(options.confirmation || '').trim() !== 'IMPORT TENANT') {
      throw new AppError(
        'اكتب IMPORT TENANT لتأكيد استيراد حزمة البيانات.',
        'TENANT_IMPORT_CONFIRMATION_REQUIRED',
        400,
      );
    }
    const packageBuffer = this.unwrapFirstRunPackage(file, options);
    try {
      const report = await importTenantPackage(this.db as unknown as Kysely<any>, packageBuffer, {
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        mode: 'desktop',
        allowTenantMismatch: true,
        allowTenantPlanUpdate: true,
        // Licensed first-run import into an empty install: the
        // package users ARE the owner logins being moved.
        allowCredentialImport: true,
        strategy: 'auto',
        accountingIntegrity: this.accountingIntegrity
          ? (trx, tid) => this.accountingIntegrity!.inspectInTransaction(trx, tid)
          : undefined,
      });
      this.authCache?.invalidateTenant(scope.tenantId);
      return { ok: true, report, status: await this.getStatus() };
    } catch (error) {
      if (error instanceof TenantPackageError) {
        throw new AppError(error.message, `TENANT_${error.code}`, 400, {
          detail: error.message,
          ...(error.details ?? {}),
        });
      }
      throw error;
    }
  }
}
