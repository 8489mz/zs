import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequireAnyPermission } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { SettingsImportService } from '../services/settings-import.service';
import { ImportRowsDto } from '../dto/settings-write.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';
import { FeatureGuard } from '../../../core/auth/guards/feature.guard';

@Controller(['api/import', 'api/v1/import'])
@UseGuards(SessionAuthGuard, PermissionsGuard, FeatureGuard)
@RequireFeature('import')
export class SettingsImportController {
  constructor(private readonly importService: SettingsImportService) {}

  @Post('products')
  @RequireAnyPermission('settings', 'canManageSettings')
  importProducts(@Body() payload: ImportRowsDto, @Req() req: RequestWithAuth) {
    this.importService.assertAdmin(req.authContext);
    return this.importService.importProducts(payload.rows || [], req.authContext!);
  }

  @Post('customers')
  @RequireAnyPermission('settings', 'canManageSettings')
  importCustomers(@Body() payload: ImportRowsDto, @Req() req: RequestWithAuth) {
    this.importService.assertAdmin(req.authContext);
    return this.importService.importCustomers(payload.rows || [], req.authContext!);
  }

  @Post('suppliers')
  @RequireAnyPermission('settings', 'canManageSettings')
  importSuppliers(@Body() payload: ImportRowsDto, @Req() req: RequestWithAuth) {
    this.importService.assertAdmin(req.authContext);
    return this.importService.importSuppliers(payload.rows || [], req.authContext!);
  }

  @Post('opening-stock')
  @RequireAnyPermission('settings', 'canManageSettings')
  importOpeningStock(@Body() payload: ImportRowsDto, @Req() req: RequestWithAuth) {
    this.importService.assertAdmin(req.authContext);
    return this.importService.importOpeningStock(payload.rows || [], req.authContext!);
  }

  @Post('employees')
  @RequireAnyPermission('hrEmployees', 'hr')
  importEmployees(@Body() payload: ImportRowsDto, @Req() req: RequestWithAuth) {
    this.importService.assertEmployeeImporter(req.authContext);
    return this.importService.importEmployees(payload.rows || [], req.authContext!);
  }
}
