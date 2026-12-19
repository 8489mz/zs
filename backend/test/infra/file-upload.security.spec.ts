import assert from 'node:assert/strict';
import { PurchasesController } from '../../src/modules/purchases/purchases.controller';
import { PurchasesService } from '../../src/modules/purchases/purchases.service';
import { SupplierPaymentSchedulesService } from '../../src/modules/purchases/services/supplier-payment-schedules.service';
import { BadRequestException } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

function tempUpload(originalname: string, content: Buffer, mimetype: string): any {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-attach-spec-'));
  const filename = 'random-uuid';
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content);
  return { originalname, size: content.length, mimetype, filename, destination: dir, path: filePath };
}

async function run(): Promise<void> {
  const service = {
    getPurchaseAttachment: async () => ({ attachment: { file_url: 'safe.pdf' } }),
  } as unknown as PurchasesService;

  const controller = new PurchasesController(service, {} as unknown as SupplierPaymentSchedulesService);

  // 1. Double extension check
  const file1 = tempUpload('invoice.pdf.exe', Buffer.from('%PDF-1.7'), 'application/x-msdownload');
  await assert.rejects(controller.uploadAttachment(file1), BadRequestException);
  assert.equal(fs.existsSync(file1.path), false, 'rejected upload leaves no orphan');

  // 2. Dangerous extension check
  const dangerousExts = ['.exe', '.bat', '.cmd', '.ps1', '.js', '.html', '.svg', '.zip', '.rar'];
  for (const ext of dangerousExts) {
    const file2 = tempUpload(`malicious${ext}`, Buffer.from('<html>evil</html>'), 'text/plain');
    await assert.rejects(controller.uploadAttachment(file2), BadRequestException);
    assert.equal(fs.existsSync(file2.path), false, 'rejected upload leaves no orphan');
  }

  // 3. Valid file check
  const file3 = tempUpload('invoice.pdf', Buffer.from('%PDF-1.7 body'), 'application/pdf');
  const result = await controller.uploadAttachment(file3);
  assert.strictEqual(result.fileName, 'invoice.pdf');
  assert.strictEqual(result.fileUrl, 'random-uuid.pdf');

  // 4. Download path traversal check
  const maliciousService = {
    getPurchaseAttachment: async () => ({ attachment: { file_url: '../../etc/passwd' } }),
  } as unknown as PurchasesService;
  const maliciousController = new PurchasesController(
    maliciousService,
    {} as unknown as SupplierPaymentSchedulesService,
  );
  const res = {
    sendFile: () => {},
  } as any;

  await assert.rejects(
    maliciousController.downloadPurchaseAttachment(1, 1, { authContext: {} } as any, res),
    BadRequestException,
  );
}

run()
  .then(() => {
    process.stdout.write('file-upload.security.spec.ts passed\n');
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
