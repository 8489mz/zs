/*
Closure batch 1 [S3]: offline POS claims need a registered-device
proof (server token, hash stored, tenant+user+terminal bound,
revocable); even verified, no negative stock and price drift is
bounded by the authorised discount cap, not 50%.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import {
  assertPosOfflineDeviceProof,
  hashPosOfflineDeviceToken,
  registerPosOfflineDevice,
  revokePosOfflineDevice,
} from '../../src/modules/sales/services/pos-offline-device.service';
import {
  decideOfflineSalePriceDrift,
  decideOfflineSaleStockGate,
} from '../../src/modules/sales/engines/pos-offline-sale.engine';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE pos_offline_devices (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        user_id bigint, terminal_code text, token_hash text, revoked_at timestamptz,
        last_seen_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
        UNIQUE (tenant_id, user_id, terminal_code));
    `);
    // Prompt 2: registration itself is supervisor-gated for
    // non-admins, so this token/hash/revoke harness registers as
    // the admin supervisor; the cashier approval paths are pinned
    // in prompt2-pos-offline-drawer-shift.spec.ts.
    const auth = { userId: 3, role: 'admin', tenantId: 't1', accountId: 'a1' } as unknown as AuthContext;
    const { deviceToken } = await registerPosOfflineDevice(db, auth, 'TERM-1');
    assert.ok(deviceToken.length >= 32);
    const rows = await pg.query(`SELECT token_hash FROM pos_offline_devices`);
    assert.equal((rows.rows[0] as any).token_hash, hashPosOfflineDeviceToken(deviceToken));
    assert.notEqual((rows.rows[0] as any).token_hash, deviceToken, 'raw token never stored');

    await assertPosOfflineDeviceProof(db, auth, 'TERM-1', deviceToken);
    for (const [terminal, token, who] of [
      ['TERM-1', '', auth],
      ['TERM-1', 'forged-token', auth],
      ['TERM-2', deviceToken, auth],
      ['TERM-1', deviceToken, { ...auth, userId: 9 } as unknown as AuthContext],
      ['TERM-1', deviceToken, { ...auth, tenantId: 't2' } as unknown as AuthContext],
    ] as const) {
      await assert.rejects(
        () => assertPosOfflineDeviceProof(db, who, terminal, token),
        (e: any) => e.code === 'OFFLINE_DEVICE_PROOF_REQUIRED',
      );
    }
    await revokePosOfflineDevice(db, auth, 'TERM-1');
    await assert.rejects(
      () => assertPosOfflineDeviceProof(db, auth, 'TERM-1', deviceToken),
      (e: any) => e.code === 'OFFLINE_DEVICE_PROOF_REQUIRED',
      'revoked device cannot prove a claim',
    );
    // Re-registering rotates the token.
    const rotated = await registerPosOfflineDevice(db, auth, 'TERM-1');
    assert.notEqual(rotated.deviceToken, deviceToken);
    await assertPosOfflineDeviceProof(db, auth, 'TERM-1', rotated.deviceToken);

    // No negative stock on offline sync.
    const gate = decideOfflineSaleStockGate({
      isOfflineSyncSale: true,
      allowNegativeStockSales: false,
      hasBom: false,
      isService: false,
      availableStockQty: 1,
      requiredQty: 3,
      productId: 1,
      productName: 'x',
    });
    assert.equal(gate.allowSale, false);
    assert.equal(gate.allowNegativeMovement, false);
    assert.equal(gate.shortfall, null);

    // Drift bounded by the authorised cap (default 10%), not 50%.
    const drift = (price: number, cap?: number) =>
      decideOfflineSalePriceDrift({
        isOfflineSyncSale: true,
        providedUnitPrice: price,
        allowedUnitPrice: 100,
        productId: 1,
        productName: 'x',
        source: 'pos',
        costPrice: 10,
        minSellingPrice: 10,
        ...(cap !== undefined ? { maxDriftPercent: cap } : {}),
      }).acceptWithAudit;
    assert.equal(drift(95), true);
    assert.equal(drift(80), false, '20% drift exceeds the 10% cap');
    assert.equal(drift(60), false, 'no 50% swallow');
    assert.equal(drift(80, 25), true, 'a wider authorised cap admits it');
    console.log('closure-batch1-s3-offline-device.spec: ok');
  } finally {
    await db.destroy();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
