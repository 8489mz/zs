/*
Closure batch 1 [SA3]: purchase files live under
uploads/<tenantFolder>/purchases; legacy shared files are read-only
fallback for row-owned basenames; backup entries outside the tenant
purchases dir / unreferenced / nested / duplicate / diagnostics
reject the whole restore before any write; symlinks refuse; a
file_url claim must exist in the caller's tenant dir.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertTenantPurchaseFileClaimable,
  resolveTenantPurchaseFile,
  tenantPurchasesDir,
  tenantUploadFolder,
  validateBackupPurchaseEntries,
  writeTenantPurchaseFile,
} from '../../src/core/uploads/tenant-purchase-files';
import { restoreBackupFiles } from '../../src/modules/settings/services/settings-backup-desktop';

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'zs-sa3-'));
  process.env.Z_DATA_DIR = root;

  // Collision-safe folder: ids that sanitize alike stay distinct.
  assert.notEqual(tenantUploadFolder('a/b'), tenantUploadFolder('a_b'));
  assert.equal(tenantUploadFolder('tenant-a'), tenantUploadFolder('tenant-a'));

  const referenced = new Set(['ref.pdf']);
  const folder = tenantUploadFolder('tenant-a');
  // Accepted: tenant dir entry and legacy shared entry (referenced).
  assert.equal(
    validateBackupPurchaseEntries([{ name: `uploads/${folder}/purchases/ref.pdf` }], 'tenant-a', referenced).length,
    1,
  );
  assert.equal(
    validateBackupPurchaseEntries([{ name: 'uploads/purchases/ref.pdf' }], 'tenant-a', referenced).length,
    1,
  );
  // Rejected whole-op: unreferenced, nested, duplicate, diagnostics,
  // other tenant, unknown.
  for (const entries of [
    [{ name: 'uploads/purchases/unref.pdf' }],
    [{ name: `uploads/${folder}/purchases/nested/ref.pdf` }],
    [{ name: 'uploads/purchases/ref.pdf' }, { name: `uploads/${folder}/purchases/ref.pdf` }],
    [{ name: 'diagnostics/tenant-a/app.log' }],
    [{ name: `uploads/${tenantUploadFolder('tenant-b')}/purchases/ref.pdf` }],
    [{ name: 'uploads/tenant-a/mine.txt' }],
    [{ name: 'evil.txt' }],
  ]) {
    assert.throws(
      () => validateBackupPurchaseEntries(entries, 'tenant-a', referenced),
      (e: any) => e.code === 'BACKUP_UNSAFE_ENTRY_PATH',
      JSON.stringify(entries),
    );
  }

  // Legacy fallback read + claim gate (tenant dir only).
  mkdirSync(join(root, 'uploads', 'purchases'), { recursive: true });
  writeFileSync(join(root, 'uploads', 'purchases', 'legacy.pdf'), 'legacy');
  const resolved = await resolveTenantPurchaseFile('tenant-a', 'legacy.pdf');
  assert.ok(resolved && resolved.legacy, 'legacy shared file resolves as fallback');
  await assert.rejects(
    () => assertTenantPurchaseFileClaimable('tenant-a', 'legacy.pdf'),
    (e: any) => e.code === 'PURCHASE_ATTACHMENT_FILE_NOT_OWNED',
    'claiming a legacy/shared file is refused',
  );
  await writeTenantPurchaseFile('tenant-a', 'mine.pdf', Buffer.from('x'));
  assert.equal(await assertTenantPurchaseFileClaimable('tenant-a', 'mine.pdf'), 'mine.pdf');
  await assert.rejects(
    () => assertTenantPurchaseFileClaimable('tenant-b', 'mine.pdf'),
    (e: any) => e.code === 'PURCHASE_ATTACHMENT_FILE_NOT_OWNED',
    "another tenant cannot claim this tenant's file",
  );
  await assert.rejects(
    () => assertTenantPurchaseFileClaimable('tenant-a', '../mine.pdf'),
    (e: any) => e.code === 'PURCHASE_FILE_PATH_INVALID',
  );

  // Symlink refusal on download resolution and restore write.
  const dir = tenantPurchasesDir('tenant-a');
  symlinkSync(join(root, 'uploads', 'purchases', 'legacy.pdf'), join(dir, 'link.pdf'));
  await assert.rejects(
    () => resolveTenantPurchaseFile('tenant-a', 'link.pdf'),
    (e: any) => e.code === 'PURCHASE_FILE_SYMLINK_REFUSED',
  );
  await assert.rejects(
    () =>
      restoreBackupFiles(
        [{ name: `uploads/${folder}/purchases/link.pdf`, data: Buffer.from('x') }],
        'tenant-a',
        new Set(['link.pdf']),
      ),
    (e: any) => e.code === 'PURCHASE_FILE_SYMLINK_REFUSED',
  );
  assert.equal(existsSync(join(dir, 'mine.pdf')), true);
  console.log('closure-batch1-sa3-tenant-purchase-files.spec: ok');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
