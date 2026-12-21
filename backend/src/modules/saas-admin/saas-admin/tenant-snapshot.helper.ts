import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { exportTenantPackage } from '../../../core/tenant-transfer/tenant-package';

function safePart(value: string): string {
  return (
    String(value || 'tenant')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'tenant'
  );
}

/**
 * INV-SAAS-TENANT-ACTION-SAFETY: destructive tenant actions fail
 * closed unless a fresh .zsbak snapshot was written first.
 */
export async function writeTenantSnapshot(
  db: Kysely<Database>,
  tenant: { id: string; slug: string },
  reason: string,
): Promise<{ fileName: string; buffer: Buffer }> {
  const { buffer } = await exportTenantPackage(db as unknown as Kysely<any>, tenant.id, {
    source: `cloud:saas-admin:${safePart(reason)}`,
    allocateOfflineBlock: false,
  });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `${safePart(tenant.slug)}-${safePart(reason)}-${stamp}.zsbak`;
  const dir = join(process.cwd(), 'uploads', 'tenant-snapshots');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, fileName), buffer, { flag: 'wx' });
  return { fileName, buffer };
}
