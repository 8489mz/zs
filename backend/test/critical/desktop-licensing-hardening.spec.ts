import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { ActivationService } from '../../src/modules/activation/activation.service';
import { DesktopActivationGuard } from '../../src/modules/activation/desktop-activation.guard';
import {
  healPersistedLicenseMirrors,
  readPersistedLicenseCandidates,
  readPersistedMonotonicMs,
  writePersistedLicenseCode,
  writePersistedMonotonicIso,
} from '../../src/modules/activation/utils/license-file-store';
import {
  componentHashesPresent,
  countMatchingComponents,
  decodeDeviceRequestCode,
  encodeDeviceRequestCode,
  getMachineFingerprint,
  sanitizeHardwareValue,
} from '../../src/modules/activation/utils/machine-fingerprint';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

function signEd25519(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
): string {
  const payloadBase64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = cryptoSign(null, Buffer.from(payloadBase64, 'utf8'), privateKey).toString('base64url');
  return `${payloadBase64}.${sig}`;
}

async function runStaticAndUnitContracts(): Promise<void> {
  // 1) 2-of-3 live components: full 64-hex and compact 16-hex (from ZSR1).
  const live = {
    machineGuid: 'A1B2C3D4E5F60718'.padEnd(64, 'A'),
    boardBios: '1122334455667788'.padEnd(64, 'B'),
    disk: '9988776655443322'.padEnd(64, 'C'),
  };
  assert.equal(countMatchingComponents({ ...live, disk: 'D'.repeat(64) }, live), 2);
  assert.equal(
    countMatchingComponents({ machineGuid: live.machineGuid, boardBios: 'E'.repeat(64), disk: 'F'.repeat(64) }, live),
    1,
  );
  assert.equal(componentHashesPresent(live), 3);
  assert.equal(componentHashesPresent(undefined), 0);

  // 2) ZSR1 Device Request Code encode/decode + CRC-16 tamper detection + 2-of-3 short-hash matching.
  const reqCode = encodeDeviceRequestCode(live);
  assert.ok(reqCode.startsWith('ZSR1-'), 'request code must carry ZSR1 prefix');
  const decoded = decodeDeviceRequestCode(reqCode);
  assert.ok(decoded, 'valid ZSR1 code must decode');
  assert.equal(decoded!.presentCount, 3);
  assert.equal(countMatchingComponents(decoded!.componentHashes, live), 3);
  assert.equal(
    countMatchingComponents(decoded!.componentHashes, { ...live, machineGuid: '0'.repeat(64) }),
    2,
    'replacing Windows (MachineGuid) must still match 2-of-3',
  );
  assert.equal(
    countMatchingComponents(decoded!.componentHashes, { ...live, disk: '0'.repeat(64) }),
    2,
    'replacing fixed disk must still match 2-of-3',
  );
  assert.equal(
    countMatchingComponents(decoded!.componentHashes, {
      machineGuid: '0'.repeat(64),
      boardBios: '1'.repeat(64),
      disk: live.disk,
    }),
    1,
    'moving to another PC (2+ changed parts) must fail 2-of-3',
  );
  const corruptedChar = reqCode.endsWith('A') ? 'B' : 'A';
  assert.equal(decodeDeviceRequestCode(reqCode.slice(0, -1) + corruptedChar), null, 'CRC-16 must catch copy typos');

  // 3) OEM placeholder filtering
  assert.equal(sanitizeHardwareValue('To Be Filled By O.E.M.'), '');
  assert.equal(sanitizeHardwareValue('Default string'), '');
  assert.equal(sanitizeHardwareValue('00000000-0000-0000-0000-000000000000'), '');
  assert.equal(sanitizeHardwareValue('WD-WCC6Y4KV9231'), 'WD-WCC6Y4KV9231');

  // 4) Frontend holds no license check and no fixed salt.
  const feActivation = read('frontend/src/lib/activation.ts');
  assert.ok(
    !/SECRET_SALT|verifyLicense|generateLicenseKey/.test(feActivation),
    'FE activation must not check licenses',
  );
  const guard = read('frontend/src/shared/components/ActivationGuard.tsx');
  assert.ok(
    !/verifyLicense|localStorage|getHardwareId/.test(guard),
    'ActivationGuard must be backend-gated pass-through',
  );

  // 5) Backend is authoritative + public key synchronized with Electron ASAR gate.
  const service = read('backend/src/modules/activation/activation.service.ts');
  for (const needle of [
    'verifyStoredRecord',
    'resolveMonotonicNow',
    'monotonicLastSeenAt',
    'onModuleInit',
    'ACTIVATION_ENFORCED',
    'EMBEDDED_ACTIVATION_PUBLIC_KEY',
    'countMatchingComponents',
    'plan',
    'maxBranches',
    'maxDevices',
  ]) {
    assert.ok(service.includes(needle), `activation service must include ${needle}`);
  }
  assert.ok(service.includes('execFileSync'), 'registry monotonic must use execFileSync (no shell)');

  const extractPem = (src: string) => {
    const m = src.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/);
    return m ? m[0].replace(/\\n/g, '\n').trim() : '';
  };
  const beKey = extractPem(read('backend/src/modules/activation/activation-public-key.ts'));
  const elKey = extractPem(read('frontend/electron/activation-public-key.cjs'));
  assert.ok(beKey && beKey === elKey, 'Backend and Electron embedded public keys must match identically');

  // 6) Electron never stores legacy unsigned registry keys; enforces packaged activation & blocks env pubkey override.
  const main = read('frontend/electron/main.cjs');
  assert.ok(
    !main.includes('writeRegistryLicense') && !main.includes('ZSystemsLicense'),
    'electron must not store legacy unsigned registry license/hardwareId',
  );
  assert.ok(main.includes('LICENSE_CODE_REGEX'), 'electron must regex-validate license codes');
  assert.ok(!/execSync\(/.test(main), 'electron main must not use shell execSync');
  assert.ok(
    main.includes("ACTIVATION_ENFORCED: app.isPackaged ? 'true'"),
    'packaged Electron must hardcode ACTIVATION_ENFORCED=true',
  );
  assert.ok(
    main.includes("ACTIVATION_PUBLIC_KEY: app.isPackaged ? ''"),
    'packaged Electron must refuse ACTIVATION_PUBLIC_KEY env override',
  );

  const actModule = read('backend/src/modules/activation/activation.module.ts');
  assert.ok(
    actModule.includes('APP_GUARD') && actModule.includes('DesktopActivationGuard'),
    'DesktopActivationGuard must be registered as APP_GUARD',
  );

  const backupSvc = read('backend/src/modules/settings/services/settings-backup.service.ts');
  assert.ok(
    backupSvc.includes('snapshotLocalActivationSettings') && backupSvc.includes('restoreLocalActivationSettings'),
    'backup restore must preserve local machine activation settings',
  );

  // 7) Studio issues the same payload shape (plan/features/branches/devices/components).
  const studio = read('tools/activation-studio/index.mjs');
  for (const needle of ['componentHashes', 'maxBranches', 'maxDevices', 'features', 'ed25519', 'RSA-SHA256']) {
    assert.ok(studio.includes(needle), `activation-studio must include ${needle}`);
  }
}

async function runBehavioralScenarios(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const tempDir = mkdtempSync(join(tmpdir(), 'zs-lic-spec-'));
  const prevLicenseFile = process.env.ZS_LICENSE_FILE;
  const prevLegacyFlag = process.env.ZS_LEGACY_PRE_ENFORCEMENT_DB;
  const prevTenant = process.env.TENANT_ID;
  const prevAccount = process.env.ACCOUNT_ID;
  process.env.ZS_LICENSE_FILE = join(tempDir, 'license.zslic');
  process.env.TENANT_ID = 'local-tenant';
  process.env.ACCOUNT_ID = 'local-tenant';
  delete process.env.ZS_LEGACY_PRE_ENFORCEMENT_DB;

  try {
    await pg.exec(`
      CREATE TABLE settings (
        key text NOT NULL,
        value text,
        tenant_id text NOT NULL,
        account_id text NOT NULL,
        PRIMARY KEY (tenant_id, key)
      );
      CREATE TABLE users (
        id bigserial PRIMARY KEY,
        tenant_id text,
        account_id text,
        username text
      );
    `);

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const configMap: Record<string, unknown> = {
      LICENSE_MODE: 'desktop',
      APP_MODE: 'SELF_CONTAINED',
      ACTIVATION_ENFORCED: true,
      ACTIVATION_PUBLIC_KEY: publicPem,
      TENANT_ID: 'local-tenant',
      ACCOUNT_ID: 'local-tenant',
    };
    const cfg = { get: (k: string) => configMap[k] } as unknown as ConfigService;
    const svc = new ActivationService(db, cfg);
    const guard = new DesktopActivationGuard(svc);
    const fp = getMachineFingerprint();

    const makeCtx = (url: string) => ({ switchToHttp: () => ({ getRequest: () => ({ url }) }) }) as any;

    // A) Unactivated fresh install: guard allows /api/activation/status, blocks /api/sales.
    assert.equal(await guard.canActivate(makeCtx('/api/activation/status')), true);
    await assert.rejects(() => guard.canActivate(makeCtx('/api/sales')), UnauthorizedException);

    // B) Legacy pre-enforcement DB with existing user:
    await (db as any)
      .insertInto('users')
      .values({ tenant_id: 'local-tenant', account_id: 'local-tenant', username: 'owner' })
      .execute();
    process.env.ZS_LEGACY_PRE_ENFORCEMENT_DB = 'true';

    // B1) No legacyOrigin yet -> 14-day non-blocking grace window!
    const graceStatus = await svc.getStatus();
    assert.equal(graceStatus.activated, true, 'legacy DB without OTA must enter 14-day grace');
    assert.equal(graceStatus.activationMode, 'legacy_grace');
    assert.ok((graceStatus.graceDaysRemaining || 0) >= 13 && (graceStatus.graceDaysRemaining || 0) <= 14);

    // B2) Expired 15-day grace -> locked!
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    await (db as any)
      .updateTable('settings')
      .set({ value: fifteenDaysAgo })
      .where('key', '=', 'activation.legacyGraceStartedAt')
      .execute();
    const expiredGrace = await svc.getStatus();
    assert.equal(expiredGrace.activated, false, 'expired 14-day legacy grace must require activation');
    assert.equal(expiredGrace.activationMode, 'required');

    // B3) Legacy DB with matching legacyOrigin (from OTA) -> legacy_exempt (infinite on same PC)!
    await (db as any)
      .insertInto('settings')
      .values({
        tenant_id: 'local-tenant',
        account_id: 'local-tenant',
        key: 'activation.legacyOrigin',
        value: JSON.stringify({
          version: 1,
          componentHashes: fp.componentHashes,
          stampedAt: new Date().toISOString(),
        }),
      })
      .execute();
    if (componentHashesPresent(fp.componentHashes) >= 2) {
      const exemptStatus = await svc.getStatus();
      assert.equal(exemptStatus.activated, true, 'matching legacyOrigin must exempt existing customer on same PC');
      assert.equal(exemptStatus.activationMode, 'legacy_exempt');
    }

    // B4) Legacy DB copied to another PC (non-matching legacyOrigin) -> blocked immediately!
    await (db as any)
      .updateTable('settings')
      .set({
        value: JSON.stringify({
          version: 1,
          componentHashes: {
            machineGuid: '11'.repeat(32),
            boardBios: '22'.repeat(32),
            disk: '33'.repeat(32),
          },
          stampedAt: new Date().toISOString(),
        }),
      })
      .where('key', '=', 'activation.legacyOrigin')
      .execute();
    const movedLegacy = await svc.getStatus();
    assert.equal(movedLegacy.activated, false, 'copied legacy DB on another PC must be blocked');

    delete process.env.ZS_LEGACY_PRE_ENFORCEMENT_DB;

    // C) Perpetual Ed25519 license via ZSR1 -> survives DB settings wipe (via license.zslic) AND 5-year clock rollback!
    const decodedReq = decodeDeviceRequestCode(fp.requestCode);
    const perpetualCode = signEd25519(
      {
        machineId: fp.machineId,
        ...(decodedReq && decodedReq.presentCount >= 2
          ? { componentHashes: decodedReq.componentHashes }
          : { machineHash: fp.fingerprintHash }),
        customerName: 'عميل دائم',
        issuedAt: new Date().toISOString(),
        expiresAt: null,
        mode: 'desktop',
        plan: 'pro',
      },
      privateKey,
    );
    const actRes = await svc.activate({ activationCode: perpetualCode } as any);
    assert.equal(actRes.ok, true);
    assert.equal(actRes.activated, true);
    assert.equal(actRes.activationMode, 'licensed');
    assert.equal(existsSync(process.env.ZS_LICENSE_FILE), true, 'license.zslic must be persisted outside DB');
    assert.equal(await guard.canActivate(makeCtx('/api/sales')), true, 'guard must allow API after activation');

    // Simulate dead CMOS battery (monotonic 5 years in the future) -> perpetual license MUST stay active!
    const fiveYearsAhead = new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000).toISOString();
    await (db as any)
      .insertInto('settings')
      .values({
        tenant_id: 'local-tenant',
        account_id: 'local-tenant',
        key: 'activation.monotonicLastSeenAt',
        value: fiveYearsAhead,
      })
      .onConflict((oc: any) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: fiveYearsAhead }))
      .execute();
    const perpetualClockStatus = await svc.getStatus();
    assert.equal(perpetualClockStatus.activated, true, 'perpetual license must NEVER lock out on CMOS clock rollback');
    assert.equal(perpetualClockStatus.clockRolledBack, false);

    // Simulate pg_restore wiping `settings` -> auto-recovers from license.zslic!
    await (db as any).deleteFrom('settings').where('key', '=', 'activation.license').execute();
    const recoveredStatus = await svc.getStatus();
    assert.equal(
      recoveredStatus.activated,
      true,
      'activation must auto-recover from ProgramData license.zslic after DB wipe',
    );

    // D) Time-limited license WITH 48-hour clock rollback -> MUST block!
    const timedCode = signEd25519(
      {
        machineId: fp.machineId,
        ...(decodedReq && decodedReq.presentCount >= 2
          ? { componentHashes: decodedReq.componentHashes }
          : { machineHash: fp.fingerprintHash }),
        customerName: 'عميل سنوي',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        mode: 'desktop',
      },
      privateKey,
    );
    await svc.activate({ activationCode: timedCode } as any);
    const twoDaysAhead = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    await (db as any)
      .insertInto('settings')
      .values({
        tenant_id: 'local-tenant',
        account_id: 'local-tenant',
        key: 'activation.monotonicLastSeenAt',
        value: twoDaysAhead,
      })
      .onConflict((oc: any) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: twoDaysAhead }))
      .execute();
    const rolledBackTimed = await svc.getStatus();
    assert.equal(rolledBackTimed.clockRolledBack, true, 'time-limited license must detect >24h clock rollback');
    assert.equal(rolledBackTimed.activated, false, 'time-limited license must block on >24h clock rollback');

    // E) Dual-mirror license-file-store (install runtime/license + ProgramData):
    const mirrorRoot = mkdtempSync(join(tmpdir(), 'zs-be-dual-mirror-'));
    const prevLicForMirror = process.env.ZS_LICENSE_FILE;
    delete process.env.ZS_LICENSE_FILE;
    try {
      const mirrorOpts = {
        platform: 'win32' as NodeJS.Platform,
        installLicenseDir: join(mirrorRoot, 'D_ZSystems', 'runtime', 'license'),
        programDataDir: join(mirrorRoot, 'C_ProgramData'),
        appDataDir: join(mirrorRoot, 'C_AppData'),
        homeDir: join(mirrorRoot, 'C_Home'),
      };
      const installLicFile = join(mirrorOpts.installLicenseDir, 'license.zslic');
      const programDataLicFile = join(mirrorOpts.programDataDir, 'ZSystems', 'license.zslic');

      const saved = writePersistedLicenseCode(perpetualCode, mirrorOpts);
      assert.ok(saved, 'dual-mirror write must succeed');
      assert.equal(existsSync(installLicFile), true, 'backend must write install-local license mirror');
      assert.equal(existsSync(programDataLicFile), true, 'backend must write ProgramData license mirror');

      // Wipe ProgramData (Windows reinstall) -> candidates still find install mirror -> heal restores ProgramData!
      rmSync(programDataLicFile, { force: true });
      const candidates = readPersistedLicenseCandidates(mirrorOpts);
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0].code, perpetualCode);
      const healed = healPersistedLicenseMirrors(perpetualCode, mirrorOpts);
      assert.equal(healed.length, 1);
      assert.equal(existsSync(programDataLicFile), true, 'healPersistedLicenseMirrors must restore ProgramData');

      // Monotonic timestamp mirrors to both dirs and reads highest across surviving mirrors.
      const futureIso = '2026-12-29T12:00:00.000Z';
      writePersistedMonotonicIso(futureIso, mirrorOpts);
      rmSync(join(mirrorOpts.programDataDir, 'ZSystems', 'monotonic.json'), { force: true });
      assert.equal(
        readPersistedMonotonicMs(mirrorOpts),
        Date.parse(futureIso),
        'monotonic clock must survive ProgramData wipe via install-local mirror',
      );
    } finally {
      if (prevLicForMirror === undefined) delete process.env.ZS_LICENSE_FILE;
      else process.env.ZS_LICENSE_FILE = prevLicForMirror;
      rmSync(mirrorRoot, { recursive: true, force: true });
    }
  } finally {
    if (prevLicenseFile === undefined) delete process.env.ZS_LICENSE_FILE;
    else process.env.ZS_LICENSE_FILE = prevLicenseFile;
    if (prevLegacyFlag === undefined) delete process.env.ZS_LEGACY_PRE_ENFORCEMENT_DB;
    else process.env.ZS_LEGACY_PRE_ENFORCEMENT_DB = prevLegacyFlag;
    if (prevTenant === undefined) delete process.env.TENANT_ID;
    else process.env.TENANT_ID = prevTenant;
    if (prevAccount === undefined) delete process.env.ACCOUNT_ID;
    else process.env.ACCOUNT_ID = prevAccount;
    rmSync(tempDir, { recursive: true, force: true });
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await runStaticAndUnitContracts();
  await runBehavioralScenarios();
  console.log('desktop-licensing-hardening.spec: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
