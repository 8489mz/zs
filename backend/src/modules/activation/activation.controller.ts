import { BadRequestException, Body, Controller, Get, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import {
  boundedFileInterceptor,
  PACKAGE_UPLOAD_EXTENSIONS,
  PACKAGE_UPLOAD_MAX_BYTES,
  withUploadedFileBuffer,
} from '../../core/uploads/bounded-upload';
import { ActivationService } from './activation.service';
import { ActivateAppDto } from './dto/activate-app.dto';
import { InitializeAppDto } from './dto/initialize-app.dto';
import { ActivationImportPackageDto, ActivationPreviewPackageDto } from './dto/import-package.dto';

@Controller(['api/activation', 'api/v1/activation'])
export class ActivationController {
  constructor(private readonly activationService: ActivationService) {}

  @Get('status')
  status() {
    return this.activationService.getStatus();
  }

  @Post('activate')
  activate(@Body() dto: ActivateAppDto) {
    return this.activationService.activate(dto);
  }

  @Post('initialize')
  initialize(@Body() dto: InitializeAppDto) {
    return this.activationService.initialize(dto);
  }

  @Post('preview-package')
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: PACKAGE_UPLOAD_EXTENSIONS }),
  )
  previewPackage(@UploadedFile() file: Express.Multer.File, @Body() dto: ActivationPreviewPackageDto) {
    if (!file?.size) throw new BadRequestException('No file uploaded');
    return withUploadedFileBuffer(file, (buffer) =>
      this.activationService.previewFirstRunPackage(buffer, {
        passphrase: dto.passphrase,
        pick: dto.pick,
      }),
    );
  }

  @Post('import-package')
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: PACKAGE_UPLOAD_EXTENSIONS }),
  )
  importPackage(@UploadedFile() file: Express.Multer.File, @Body() dto: ActivationImportPackageDto) {
    if (!file?.size) throw new BadRequestException('No file uploaded');
    return withUploadedFileBuffer(file, (buffer) =>
      this.activationService.importFirstRunPackage(buffer, {
        confirmation: dto.confirmation,
        passphrase: dto.passphrase,
        pick: dto.pick,
      }),
    );
  }
}
