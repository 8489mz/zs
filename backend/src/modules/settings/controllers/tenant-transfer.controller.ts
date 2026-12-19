import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  boundedFileInterceptor,
  PACKAGE_UPLOAD_EXTENSIONS,
  PACKAGE_UPLOAD_MAX_BYTES,
  withUploadedFileBuffer,
} from '../../../core/uploads/bounded-upload';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { AdminRoleGuard } from '../../../core/auth/guards/admin-role.guard';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { ExportPkgDto, PreviewPkgDto, TenantTransferService } from '../services/tenant-transfer.service';

@Controller(['api/tenant-transfer', 'api/v1/tenant-transfer'])
@UseGuards(SessionAuthGuard, AdminRoleGuard)
export class TenantTransferController {
  constructor(private readonly transfer: TenantTransferService) {}

  @Get('info')
  info(): Record<string, unknown> {
    return { mode: this.transfer.isDesktop() ? 'desktop' : 'cloud' };
  }

  @Get('export')
  async export(@Req() req: RequestWithAuth, @Res({ passthrough: true }) res: any): Promise<StreamableFile> {
    const { buffer, fileName } = await this.transfer.exportForActor(req.authContext!);
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
    });
    return new StreamableFile(buffer);
  }

  @Post('import')
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: PACKAGE_UPLOAD_EXTENSIONS }),
  )
  async import(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    if (!file?.size) throw new BadRequestException('No file uploaded');
    const strategy =
      body?.strategy === 'auto' || body?.strategy === 'preserve' || body?.strategy === 'remap'
        ? body.strategy
        : undefined;
    return withUploadedFileBuffer(file, (buffer) =>
      this.transfer.importForActor(req.authContext!, buffer, {
        confirmation: typeof body?.confirmation === 'string' ? body.confirmation : undefined,
        passphrase: typeof body?.passphrase === 'string' ? body.passphrase : undefined,
        pick: typeof body?.pick === 'string' ? body.pick : undefined,
        strategy,
      }),
    );
  }

  @Post('export')
  async exportWithOptions(
    @Body() body: ExportPkgDto,
    @Req() req: RequestWithAuth,
    @Res({ passthrough: true }) res: any,
  ): Promise<StreamableFile> {
    const { buffer, fileName } = await this.transfer.exportForActor(req.authContext!, {
      passphrase: body?.passphrase,
    });
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
    });
    return new StreamableFile(buffer);
  }

  @Post('preview')
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: PACKAGE_UPLOAD_EXTENSIONS }),
  )
  async preview(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: PreviewPkgDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    if (!file?.size) throw new BadRequestException('No file uploaded');
    const preview = await withUploadedFileBuffer(file, (buffer) =>
      this.transfer.previewForActor(req.authContext!, buffer, {
        passphrase: body?.passphrase,
        pick: body?.pick,
        strategy: body?.strategy,
      }),
    );
    return { ok: true, preview };
  }
}
