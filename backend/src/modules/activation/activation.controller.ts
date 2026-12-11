import {
  BadRequestException,
  Body,
  Controller,
  Get,
  MaxFileSizeValidator,
  ParseFilePipe,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ActivationService } from './activation.service';
import { ActivateAppDto } from './dto/activate-app.dto';
import { InitializeAppDto } from './dto/initialize-app.dto';
import { ActivationImportPackageDto, ActivationPreviewPackageDto } from './dto/import-package.dto';

const MAX_PACKAGE_BYTES = 500 * 1024 * 1024;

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
  @UseInterceptors(FileInterceptor('file'))
  previewPackage(
    @UploadedFile(
      new ParseFilePipe({
        validators: [new MaxFileSizeValidator({ maxSize: MAX_PACKAGE_BYTES })],
        fileIsRequired: true,
      }),
    )
    file: Express.Multer.File,
    @Body() dto: ActivationPreviewPackageDto,
  ) {
    if (!file?.buffer?.length) throw new BadRequestException('No file uploaded');
    return this.activationService.previewFirstRunPackage(file.buffer, {
      passphrase: dto.passphrase,
      pick: dto.pick,
    });
  }

  @Post('import-package')
  @UseInterceptors(FileInterceptor('file'))
  importPackage(
    @UploadedFile(
      new ParseFilePipe({
        validators: [new MaxFileSizeValidator({ maxSize: MAX_PACKAGE_BYTES })],
        fileIsRequired: true,
      }),
    )
    file: Express.Multer.File,
    @Body() dto: ActivationImportPackageDto,
  ) {
    if (!file?.buffer?.length) throw new BadRequestException('No file uploaded');
    return this.activationService.importFirstRunPackage(file.buffer, {
      confirmation: dto.confirmation,
      passphrase: dto.passphrase,
      pick: dto.pick,
    });
  }
}
