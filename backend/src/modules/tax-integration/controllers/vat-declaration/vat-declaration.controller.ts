import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { SessionAuthGuard } from '../../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../../core/auth/guards/permissions.guard';
import { RequireAnyPermission } from '../../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../../core/auth/interfaces/request-with-auth.interface';
import { VatDeclarationService, VatDeclarationQueryDto } from '../../services/vat-declaration/vat-declaration.service';

@Controller(['api/tax-integration/vat-declaration', 'api/v1/tax-integration/vat-declaration'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireAnyPermission('accounting', 'reports')
export class VatDeclarationController {
  constructor(private readonly vatDeclarationService: VatDeclarationService) {}

  @Get()
  getDeclaration(@Query() query: VatDeclarationQueryDto, @Req() req: RequestWithAuth) {
    return this.vatDeclarationService.getDeclaration(query, req.authContext!);
  }
}
