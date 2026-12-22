import {
  Body,
  Controller,
  Get,
  ParseBoolPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  StreamableFile,
  BadRequestException,
} from '@nestjs/common';
import {
  BACKUP_UPLOAD_EXTENSIONS,
  boundedFileInterceptor,
  PACKAGE_UPLOAD_MAX_BYTES,
  withUploadedFileBuffer,
} from '../../../core/uploads/bounded-upload';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { AdminRoleGuard } from '../../../core/auth/guards/admin-role.guard';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { createReadStream } from 'fs';
import * as os from 'os';
import { SettingsBackupService } from '../services/settings-backup.service';
import { backupTempPath, removeQuietly } from '../services/settings-backup-stream';
import { CloudBackupService, CloudBackupConfig } from '../services/cloud-backup.service';
import { BackupEnvelopeDto } from '../dto/backup-envelope.dto';
import { CloudBackupConfigDto } from '../dto/settings-write.dto';

@Controller('api')
@UseGuards(SessionAuthGuard, AdminRoleGuard)
export class SettingsBackupController {
  constructor(
    private readonly backupService: SettingsBackupService,
    private readonly cloudBackupService: CloudBackupService,
  ) {}

  @Get(['backup', 'v1/backup'])
  async getBackup(@Req() req: RequestWithAuth, @Res({ passthrough: true }) res: any): Promise<StreamableFile> {
    // Stream from disk (Prompt 2, 6-1): the archive is written to a
    // temp file entry by entry and streamed to the client; it is
    // never assembled in RAM. The temp file is removed on close.
    const tempPath = backupTempPath(os.tmpdir(), 'download');
    try {
      await this.backupService.exportBackupToFile(req.authContext!, tempPath);
    } catch (error) {
      await removeQuietly(tempPath);
      throw error;
    }
    const now = new Date();
    const pad = (v: number) => String(v).padStart(2, '0');
    const fileName = `ZERP-backup-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.zip`;
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${fileName}"`,
    });
    const stream = createReadStream(tempPath);
    stream.on('close', () => void removeQuietly(tempPath));
    return new StreamableFile(stream);
  }

  @Get(['backup-snapshots', 'v1/backup-snapshots'])
  listSnapshots(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.backupService.listSnapshots(req.authContext!);
  }

  @Get(['backup/config', 'v1/backup/config'])
  getBackupConfig(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.backupService.getBackupConfig(req.authContext!);
  }

  @Post(['backup/config', 'v1/backup/config'])
  saveBackupConfig(
    @Body() payload: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.backupService.saveBackupConfig(payload, req.authContext!);
  }

  @Post(['backup/folder/test', 'v1/backup/folder/test'])
  testBackupFolder(
    @Body() payload: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.backupService.testBackupFolder(payload, req.authContext!);
  }

  @Post(['backup/save-file', 'v1/backup/save-file'])
  saveBackupToConfiguredFolder(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.backupService.saveBackupToConfiguredFolder(req.authContext!);
  }

  @Get(['backup/cloud/config', 'v1/backup/cloud/config'])
  getCloudConfig(@Req() req: RequestWithAuth): Promise<CloudBackupConfig> {
    return this.cloudBackupService.getCloudConfig(req.authContext!);
  }

  @Post(['backup/cloud/config', 'v1/backup/cloud/config'])
  saveCloudConfig(@Body() payload: CloudBackupConfigDto, @Req() req: RequestWithAuth): Promise<CloudBackupConfig> {
    return this.cloudBackupService.saveCloudConfig(payload, req.authContext!);
  }

  @Post(['backup/cloud/test', 'v1/backup/cloud/test'])
  testCloudConnection(@Req() req: RequestWithAuth): Promise<{ success: boolean; message: string }> {
    return this.cloudBackupService.testConnection(req.authContext!);
  }

  @Post(['backup/cloud/trigger', 'v1/backup/cloud/trigger'])
  triggerCloudBackupNow(@Req() req: RequestWithAuth) {
    return this.cloudBackupService.triggerCloudBackupNow(req.authContext!);
  }

  @Post(['backup/verify', 'v1/backup/verify'])
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: BACKUP_UPLOAD_EXTENSIONS }),
  )
  async verifyBackup(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: BackupEnvelopeDto,
    @Req() _req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    if (file?.size) {
      return withUploadedFileBuffer(file, (buffer) => this.backupService.verifyBackup(buffer));
    }
    if (body && Object.keys(body).length > 0) {
      // Legacy json payload fallback if it's sent as body
      return this.backupService.verifyBackup(body);
    }
    throw new BadRequestException('No backup file or payload provided');
  }

  @Post(['backup/restore', 'v1/backup/restore'])
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: BACKUP_UPLOAD_EXTENSIONS }),
  )
  async restoreBackup(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: BackupEnvelopeDto,
    @Req() req: RequestWithAuth,
    @Query('dryRun', new ParseBoolPipe({ optional: true })) dryRun?: boolean,
  ): Promise<Record<string, unknown>> {
    if (file?.size) {
      return withUploadedFileBuffer(file, (buffer) =>
        this.backupService.restoreBackup(
          { buffer, confirmation: body.confirmation || body.restoreConfirmation },
          req.authContext!,
          dryRun ?? false,
        ),
      );
    }
    if (body && Object.keys(body).length > 0) {
      return this.backupService.restoreBackup(body, req.authContext!, dryRun ?? false);
    }
    throw new BadRequestException('No backup file or payload provided');
  }
}
