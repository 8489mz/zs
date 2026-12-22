import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseIntPipe,
  BadRequestException,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  boundedFileInterceptor,
  DIAGNOSTICS_UPLOAD_MAX_BYTES,
  withUploadedFileBuffer,
  ZIP_UPLOAD_EXTENSIONS,
} from '../../core/uploads/bounded-upload';
import { Response } from 'express';
import * as fsSync from 'fs';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { SuperAdminRoleGuard } from '../../core/auth/guards/super-admin-role.guard';
import { SaasDiagnosticsService, UploadDiagnosticDto } from './saas-diagnostics.service';
import { DiagnosticsUploadRateLimitGuard } from './diagnostics-upload-rate-limit.guard';
import { resolveClientIp } from '../../common/middleware/storefront-public-rate-limit.middleware';

@Controller(['api/saas-admin/diagnostics', 'api/v1/saas-admin/diagnostics'])
export class SaasDiagnosticsController {
  constructor(private readonly diagnosticsService: SaasDiagnosticsService) {}

  /**
   * Browser GET test probe / info endpoint
   */
  @Get('upload')
  uploadInfo() {
    return {
      status: 'active',
      service: 'Z-Systems Diagnostics Telemetry Server',
      message: 'مسار استقبال ملفات التشخيص يعمل بنجاح. هذا المسار يستقبل ملفات POST المرفوعة من التطبيق.',
    };
  }

  /**
   * Public upload endpoint for desktop / offline clients
   */
  @Post('upload')
  @UseGuards(DiagnosticsUploadRateLimitGuard)
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: DIAGNOSTICS_UPLOAD_MAX_BYTES, extensions: ZIP_UPLOAD_EXTENSIONS }),
  )
  async uploadDiagnosticBundle(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: UploadDiagnosticDto,
    @Req() req: any,
  ) {
    if (!file) {
      throw new BadRequestException('ملف التقرير التشخيصي (file) مطلوب');
    }

    return withUploadedFileBuffer(file, (buffer) =>
      this.diagnosticsService.saveUploadedDiagnosticBundle(
        { ...file, buffer },
        body,
        resolveClientIp(req?.ip || req?.socket?.remoteAddress, req?.headers?.['x-real-ip']),
      ),
    );
  }

  /**
   * List client diagnostics for SaaS admin
   */
  @Get()
  @UseGuards(SessionAuthGuard, SuperAdminRoleGuard)
  async listDiagnostics(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    return this.diagnosticsService.listDiagnostics({
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 20,
      search,
    });
  }

  /**
   * Download a diagnostic zip file
   */
  @Get(':id/download')
  @UseGuards(SessionAuthGuard, SuperAdminRoleGuard)
  async downloadDiagnostic(@Param('id', ParseIntPipe) id: number, @Res({ passthrough: true }) res: Response) {
    const fileInfo = await this.diagnosticsService.getDiagnosticFile(id);

    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(fileInfo.fileName)}"`,
      'Content-Length': fileInfo.fileSizeBytes,
    });

    const stream = fsSync.createReadStream(fileInfo.filePath);
    return new StreamableFile(stream);
  }

  /**
   * Delete a diagnostic bundle
   */
  @Delete(':id')
  @UseGuards(SessionAuthGuard, SuperAdminRoleGuard)
  async deleteDiagnostic(@Param('id', ParseIntPipe) id: number) {
    return this.diagnosticsService.deleteDiagnostic(id);
  }
}
