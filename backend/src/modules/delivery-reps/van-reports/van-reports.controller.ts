import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import type { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequireAnyPermission } from '../../../core/auth/decorators/permissions.decorator';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';
import { VanReportsOverviewService } from './van-reports-overview.service';
import { VanReportsTabsService } from './van-reports-tabs.service';
import type { VanReportQuery } from './van-reports-context.helper';

/**
 * Van distribution reports V1 — read-only reporting surface.
 * A holder of `reports` (the accountant) or `deliveryRepsAdmin`
 * (the van supervisor) may read it; the van module feature gate
 * still applies on top. No write route exists here by contract.
 */
@Controller(['api/van-sales/reports', 'api/v1/van-sales/reports'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('deliveryReps')
@RequireAnyPermission('deliveryRepsAdmin', 'reports')
export class VanReportsController {
  constructor(
    private readonly overviewService: VanReportsOverviewService,
    private readonly tabsService: VanReportsTabsService,
  ) {}

  @Get('filters')
  async getFilters(@Req() req: RequestWithAuth) {
    return this.overviewService.getFilters(req.authContext!);
  }

  @Get('overview')
  async getOverview(@Req() req: RequestWithAuth, @Query() query: VanReportQuery) {
    return this.overviewService.getOverview(req.authContext!, query);
  }

  @Get('tab/:tab')
  async getTab(@Req() req: RequestWithAuth, @Param('tab') tab: string, @Query() query: VanReportQuery) {
    return this.tabsService.getTab(req.authContext!, tab, query);
  }

  @Get('export')
  async getExport(@Req() req: RequestWithAuth, @Query() query: VanReportQuery) {
    return this.tabsService.getExport(req.authContext!, query);
  }
}
