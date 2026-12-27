/*
 * Desktop backups: a killed run never looks complete, its leftovers are
 * removed at the next start, and the second-folder copy is atomic.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { copyBackupAtomic, removeBackupLeftovers } from '../../src/modules/settings/services/settings-backup-leftovers';
import { rotateOldBackups } from '../../src/modules/settings/services/settings-backup-desktop';

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-leftovers-'));
  const write = (name: string, ageMinutes: number) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'data');
    const when = new Date(Date.now() - ageMinutes * 60_000);
    fs.utimesSync(file, when, when);
    return file;
  };
  try {
    const startedAt = Date.now() - 10 * 60_000;
    write('ZERP-shop-old.zip', 60);
    write('ZERP-shop-killed.zip.writing', 30);
    write('.zs-backup-dbjson-1-ab.tmp', 30);
    write('ZERP-shop-running.zip.writing', 1);
    write('customer-file.tmp', 30);

    const interruptedAt = await removeBackupLeftovers([dir, path.join(dir, 'missing')], startedAt);
    assert.ok(interruptedAt && interruptedAt < startedAt, 'the killed archive is reported');
    assert.deepEqual(fs.readdirSync(dir).sort(), [
      'ZERP-shop-old.zip',
      'ZERP-shop-running.zip.writing',
      'customer-file.tmp',
    ]);
    assert.equal(await removeBackupLeftovers([dir], startedAt), null);

    // Unfinished files are never counted as backups by rotation.
    await rotateOldBackups(dir, 1);
    assert.ok(fs.existsSync(path.join(dir, 'ZERP-shop-old.zip')));

    const source = write('ZERP-shop-new.zip', 0);
    const copy = path.join(dir, 'ZERP-shop-copy.zip');
    await copyBackupAtomic(source, copy);
    assert.equal(fs.readFileSync(copy, 'utf8'), 'data');
    await assert.rejects(copyBackupAtomic(path.join(dir, 'absent.zip'), path.join(dir, 'ZERP-x.zip')));
    assert.ok(!fs.existsSync(path.join(dir, 'ZERP-x.zip')));
    assert.ok(!fs.existsSync(path.join(dir, 'ZERP-x.zip.writing')));

    const service = fs.readFileSync(
      path.join(__dirname, '../../src/modules/settings/services/settings-backup.service.ts'),
      'utf8',
    );
    assert.ok(service.includes('copyBackupAtomic(filePath,'), 'the second folder gets a complete file or none');
    assert.ok(service.includes('this.reportInterruptedBackup(actor)'), 'start-up reports the interrupted run');
    console.log('backup-interrupted-leftovers.spec: ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
