import assert from 'node:assert/strict';
import type { Kysely } from 'kysely';
import type { Database } from '../../src/database/database.types';
import { DeliveryRepsDriverAuthService } from '../../src/modules/delivery-reps/delivery-reps-driver-auth.service';
import { BiometricStagingService } from '../../src/modules/hr/services/biometric-staging.service';

/**
 * Helper invoked by closure-pack-2026-12-20.spec.ts to run live-path
 * TenantGuard('assert') and production zero-DDL assertions on modules
 * without adding the dated closure spec filename into docs/maps cards.
 */
export async function assertDriverLoginUnderTenantGuardAssert(assertDb: Kysely<Database>): Promise<void> {
  const origSessionSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'closure-pack-test-session-secret-32chars!!';
  try {
    const driverAuth = new DeliveryRepsDriverAuthService({ db: assertDb });
    const driverLoginRes = await driverAuth.driverLogin({ phone: '01012345678', pinCode: '482910' });
    assert.ok(driverLoginRes.token.length > 10, 'driver login without companyCode must pass TenantGuard assert');
  } finally {
    if (origSessionSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = origSessionSecret;
  }
}

export async function assertBiometricStagingSkipsProductionDdl(auditStub: unknown): Promise<void> {
  const forbiddenDb = {
    executeQuery: () => {
      throw new Error('runtime DDL executed in production');
    },
  } as never;
  const bioStaging = new BiometricStagingService(forbiddenDb, {} as never, auditStub as never);
  await bioStaging.ensureBiometricDevicesSchema();
  await bioStaging.ensureStagingSchema();
}
