/*
 * Core Pack 1 axis 5: bounded uploads + marketplace webhook cap/retention.
 *
 * Pins, driving real code:
 * 1. No raw FileInterceptor outside the central bounded factory, and
 *    all 13 upload sites route through it.
 * 2. An oversize upload is rejected at reception (413 from the real
 *    Nest/multer stack) and leaves no temp file; a within-limit file
 *    reaches the handler from disk and is cleaned up after use.
 * 3. A purchases attachment whose bytes do not match its declared
 *    type (HTML renamed .png) is rejected and leaves no orphan; a
 *    real PDF is stored under a server name with canonical extension.
 * 4. An oversize marketplace webhook payload is rejected BEFORE any
 *    DB insert (the stub db throws if touched).
 * 5. Retention deletes only terminal rows past the window
 *    (processed/rejected), never pending/unresolved, in bounded
 *    batches — driven on PGlite through the real maintenance purge.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Controller, Module, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { boundedFileInterceptor, uploadTempDir, withUploadedFileBuffer } from '../../src/core/uploads/bounded-upload';
import { PurchasesController } from '../../src/modules/purchases/purchases.controller';
import { MarketplaceSyncWebhooksReceiveService } from '../../src/modules/storefront/services/marketplace-sync-webhooks-receive.service';
import { marketplaceWebhookRetentionEligible } from '../../src/modules/storefront/engines/marketplace-webhook-event.engine';
import { DatabaseMaintenanceService } from '../../src/core/health/db-maintenance.service';
import { up as webhookEventsUp } from '../../src/database/migrations/2040000000275_marketplace_webhook_events';
import { up as signatureCaptureUp } from '../../src/database/migrations/2040000000298_marketplace_webhook_signature_capture';

const SRC = path.join(__dirname, '..', '..', 'src');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : e.name.endsWith('.ts') ? [full] : [];
  });
}

function testNoRawFileInterceptor(): void {
  let boundedSites = 0;
  for (const file of walk(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    if (file.endsWith(path.join('core', 'uploads', 'bounded-upload.ts'))) continue;
    assert.ok(!/\bFileInterceptor\s*\(/.test(text), `raw FileInterceptor in ${file}`);
    boundedSites += (text.match(/boundedFileInterceptor\s*\(/g) || []).length;
  }
  assert.equal(boundedSites, 13, 'all 13 upload sites use the bounded factory');
}

@Controller('spec-upload')
class SpecUploadController {
  @Post()
  @UseInterceptors(boundedFileInterceptor('file', { maxBytes: 1024, extensions: ['.zip'] }))
  async upload(@UploadedFile() file: Express.Multer.File) {
    const size = await withUploadedFileBuffer(file, (buf) => buf.length);
    return { size, fromDisk: !file.buffer };
  }
}
@Module({ controllers: [SpecUploadController] })
class SpecUploadModule {}

async function testOversizeRejectedAtReception(): Promise<void> {
  const app = await NestFactory.create(SpecUploadModule, { logger: false });
  await app.listen(0);
  try {
    const port = (app.getHttpServer().address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/spec-upload`;
    const before = new Set(fs.readdirSync(uploadTempDir()));

    const big = new FormData();
    big.append('file', new Blob([Buffer.alloc(4096)]), 'bundle.zip');
    const bigRes = await fetch(url, { method: 'POST', body: big });
    assert.equal(bigRes.status, 413, 'oversize rejected at reception');

    const wrongType = new FormData();
    wrongType.append('file', new Blob([Buffer.from('x')]), 'evil.html');
    const wrongRes = await fetch(url, { method: 'POST', body: wrongType });
    assert.equal(wrongRes.status, 400, 'disallowed extension rejected');

    const ok = new FormData();
    ok.append('file', new Blob([Buffer.alloc(512)]), 'bundle.zip');
    const okRes = await fetch(url, { method: 'POST', body: ok });
    assert.equal(okRes.status, 201);
    const body = (await okRes.json()) as { size: number; fromDisk: boolean };
    assert.equal(body.size, 512);
    assert.equal(body.fromDisk, true, 'large-bundle path streams to disk, not RAM');

    const after = fs.readdirSync(uploadTempDir()).filter((f) => !before.has(f));
    assert.deepEqual(after, [], 'no temp file left by rejected or consumed uploads');
  } finally {
    await app.close();
  }
}

async function testPurchasesAttachmentMagicAndOrphan(): Promise<void> {
  const controller = new PurchasesController({} as never, {} as never);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-attach-'));
  const mk = (originalname: string, content: Buffer, mimetype: string) => {
    const filename = `spec-${Math.random().toString(36).slice(2)}`;
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, content);
    return { originalname, size: content.length, mimetype, filename, destination: dir, path: filePath } as never;
  };

  const htmlAsPng = mk('invoice.png', Buffer.from('<html><script>1</script></html>'), 'image/png');
  await assert.rejects(controller.uploadAttachment(htmlAsPng));
  assert.equal(fs.existsSync((htmlAsPng as { path: string }).path), false, 'rejected file leaves no orphan');

  const pdf = mk('invoice.pdf', Buffer.from('%PDF-1.7 body'), 'application/pdf');
  const result = await controller.uploadAttachment(pdf);
  assert.ok(result.fileUrl.endsWith('.pdf'));
  assert.equal(result.fileType, 'application/pdf');
  assert.equal(fs.existsSync(path.join(dir, result.fileUrl)), true);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function testWebhookOversizeBeforeInsert(): Promise<void> {
  let touched = false;
  const db = new Proxy(
    {},
    {
      get: () => {
        touched = true;
        throw new Error('db must not be touched for oversize webhook');
      },
    },
  );
  const service = new MarketplaceSyncWebhooksReceiveService({ db: db as never });
  const oversize = { data: 'x'.repeat(1024 * 1024 + 16) };
  await assert.rejects(
    service.receiveMarketplaceWebhook('amazon' as never, oversize, undefined, {
      rawBody: Buffer.from(JSON.stringify(oversize)),
    }),
    (err: unknown) => (err as { getStatus?: () => number }).getStatus?.() === 413,
  );
  assert.equal(touched, false, 'oversize rejected before any DB access');
}

async function testRetentionOnlyTerminalRows(): Promise<void> {
  const now = new Date('2026-12-18T00:00:00Z');
  const old = new Date(now.getTime() - 100 * 24 * 3600 * 1000);
  const recent = new Date(now.getTime() - 10 * 24 * 3600 * 1000);
  assert.equal(
    marketplaceWebhookRetentionEligible({ status: 'pending', receivedAt: old, processedAt: null }, now),
    false,
  );
  assert.equal(
    marketplaceWebhookRetentionEligible({ status: 'unresolved', receivedAt: old, processedAt: null }, now),
    false,
  );
  assert.equal(
    marketplaceWebhookRetentionEligible({ status: 'processed', receivedAt: old, processedAt: old }, now),
    true,
  );
  assert.equal(
    marketplaceWebhookRetentionEligible({ status: 'processed', receivedAt: old, processedAt: recent }, now),
    false,
  );
  assert.equal(
    marketplaceWebhookRetentionEligible({ status: 'processed', receivedAt: old, processedAt: null }, now),
    false,
  );
  assert.equal(
    marketplaceWebhookRetentionEligible({ status: 'rejected', receivedAt: old, processedAt: null }, now),
    true,
  );
  assert.equal(
    marketplaceWebhookRetentionEligible({ status: 'rejected', receivedAt: recent, processedAt: null }, now),
    false,
  );

  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await webhookEventsUp(db as never);
    await signatureCaptureUp(db as never);
    const rows = [
      { status: 'pending', received_at: old, processed_at: null },
      { status: 'unresolved', received_at: old, processed_at: null },
      { status: 'processed', received_at: old, processed_at: old },
      { status: 'processed', received_at: old, processed_at: recent },
      { status: 'rejected', received_at: old, processed_at: null },
      { status: 'rejected', received_at: recent, processed_at: null },
    ];
    for (const [i, r] of rows.entries()) {
      await (db as never as Kysely<any>)
        .insertInto('marketplace_webhook_events')
        .values({
          tenant_id: null,
          account_id: null,
          marketplace: 'amazon',
          event_type: 'ORDER_CREATED',
          event_key: `k${i}`,
          dedup_key: `amazon:unresolved:k${i}`,
          payload: {},
          payload_hash: `h${i}`,
          status: r.status,
          received_at: r.received_at,
          processed_at: r.processed_at,
        })
        .execute();
    }
    const maintenance = new DatabaseMaintenanceService(db as never);
    const purged = await maintenance.purgeMarketplaceWebhookEvents(now);
    assert.equal(purged, 2, 'only old processed + old rejected purged');
    const remaining = await db.selectFrom('marketplace_webhook_events').select('status').execute();
    assert.deepEqual(remaining.map((r) => r.status).sort(), ['pending', 'processed', 'rejected', 'unresolved']);
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  testNoRawFileInterceptor();
  await testOversizeRejectedAtReception();
  await testPurchasesAttachmentMagicAndOrphan();
  await testWebhookOversizeBeforeInsert();
  await testRetentionOnlyTerminalRows();
  process.stdout.write('bounded-upload-webhook-retention.spec.ts passed\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
