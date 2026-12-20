import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const service =
  read('backend/src/modules/settings/services/settings-backup.service.ts') +
  read('backend/src/modules/settings/services/settings-backup-desktop.ts');

// Unattended actor: super_admin preferred, admin accepted.
assert.ok(service.includes("'super_admin', 'admin'"), 'unattended backup must accept super_admin+admin');
assert.ok(service.includes('findUnattendedBackupActor'), 'unattended actor finder must exist');
assert.ok(service.includes('runShutdownSafetyBackup'), 'clean-shutdown safety backup must exist');
assert.ok(service.includes('secondaryFolderPath'), 'optional secondary backup folder must exist');
assert.ok(service.includes('choose-backup-folder') === false, 'dialog IPC lives in electron, not backend');
const main = read('frontend/electron/main.cjs');
assert.ok(main.includes('choose-backup-folder'), 'electron must expose secondary folder dialog IPC');
assert.ok(main.includes('zs-shutdown-backup'), 'electron clean shutdown must request safety backup');
const backendMain = read('backend/src/main.ts');
assert.ok(backendMain.includes('zs-shutdown-backup'), 'backend must handle shutdown safety backup IPC');
console.log('desktop-auto-backup.spec: ok');
