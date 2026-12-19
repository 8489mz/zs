import { Controller, Get, Post, Put, Delete, Body, Param, Query, Req, UseGuards } from '@nestjs/common';
import { ContractingService } from '../contracting.service';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';
import { RequirePermissions } from '../../../core/auth/decorators/permissions.decorator';
import type { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import type {
  CreateSubcontractorDto,
  UpdateSubcontractorDto,
  CreateSubcontractorPaymentDto,
  CreateDailyLogDto,
  CreateRfiDto,
  AnswerRfiDto,
  CreateScheduleTaskDto,
  UpdateScheduleTaskDto,
  CreateMaterialRequisitionDto,
  CreateMasterPriceItemDto,
  UpdateMasterPriceItemDto,
} from '../dto/contracting.dto';

// Core Pack 1 (route-permission lock): NO class-level
// @AllowAuthenticated here. Every route carries its own
// @RequirePermissions/@RequireAnyPermission using the existing
// vertical keys; financial/posting/payment/retention/PIN routes
// additionally require the strongest existing key for the act
// ('accounting' for books, 'canManageSettings' for credentials/PIN,
// 'canDelete' for destructive deletes, 'canViewProfit' for profit
// reads). Pinned by test/critical/route-permission-guard.spec.ts.
@Controller(['contracting', 'api/contracting', 'api/v1/contracting'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('contracting')
export class ContractingFieldController {
  constructor(private readonly contractingService: ContractingService) {}

  // --------------------------------------------------------------------------
  // 5.1 Subcontractors Master Directory & Financial Ledger
  // --------------------------------------------------------------------------

  @RequirePermissions('contractingSubcontractors')
  @Get('subcontractors')
  async getSubcontractors(
    @Query('search') search?: string,
    @Query('tradeSpecialty') tradeSpecialty?: string,
    @Query('status') status?: string,
    @Req() req?: RequestWithAuth,
  ) {
    return this.contractingService.getSubcontractors(req!.authContext!, { search, tradeSpecialty, status });
  }

  @RequirePermissions('contractingSubcontractors')
  @Get('subcontractors/:id')
  async getSubcontractorById(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.contractingService.getSubcontractorById(req.authContext!, Number(id));
  }

  @RequirePermissions('contractingSubcontractors')
  @Post('subcontractors')
  async createSubcontractor(@Body() dto: CreateSubcontractorDto, @Req() req: RequestWithAuth) {
    return this.contractingService.createSubcontractor(req.authContext!, dto);
  }

  @RequirePermissions('contractingSubcontractors')
  @Put('subcontractors/:id')
  async updateSubcontractor(@Param('id') id: string, @Body() dto: UpdateSubcontractorDto, @Req() req: RequestWithAuth) {
    return this.contractingService.updateSubcontractor(req.authContext!, Number(id), dto);
  }

  @RequirePermissions('contractingSubcontractors', 'canDelete')
  @Delete('subcontractors/:id')
  async deleteSubcontractor(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.contractingService.deleteSubcontractor(req.authContext!, Number(id));
  }

  @RequirePermissions('contractingSubcontractors', 'accounting')
  @Get('subcontractors/:id/ledger')
  async getSubcontractorLedger(
    @Param('id') id: string,
    @Query('projectId') projectId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Req() req?: RequestWithAuth,
  ) {
    return this.contractingService.getSubcontractorLedger(req!.authContext!, Number(id), {
      projectId,
      fromDate,
      toDate,
    });
  }

  @RequirePermissions('contractingSubcontractors', 'accounting')
  @Post('subcontractors/payments')
  async createSubcontractorPayment(@Body() dto: CreateSubcontractorPaymentDto, @Req() req: RequestWithAuth) {
    return this.contractingService.createSubcontractorPayment(req.authContext!, dto);
  }

  // --------------------------------------------------------------------------
  // 6. Site Daily Logs
  // --------------------------------------------------------------------------

  @RequirePermissions('contractingDailyLogs')
  @Get('projects/:projectId/daily-logs')
  async getDailyLogs(@Param('projectId') projectId: string, @Req() req: RequestWithAuth) {
    return this.contractingService.getDailyLogs(req.authContext!, projectId);
  }

  @RequirePermissions('contractingDailyLogs')
  @Post('projects/:projectId/daily-logs')
  async createDailyLog(
    @Param('projectId') projectId: string,
    @Body() dto: CreateDailyLogDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.contractingService.createDailyLog(req.authContext!, projectId, dto);
  }

  // --------------------------------------------------------------------------
  // 7. RFIs (Technical Office)
  // --------------------------------------------------------------------------

  @RequirePermissions('contractingProjects')
  @Get('projects/:projectId/rfis')
  async getRfiList(@Param('projectId') projectId: string, @Req() req: RequestWithAuth) {
    return this.contractingService.getRfiList(req.authContext!, projectId);
  }

  @RequirePermissions('contractingProjects')
  @Post('projects/:projectId/rfis')
  async createRfi(@Param('projectId') projectId: string, @Body() dto: CreateRfiDto, @Req() req: RequestWithAuth) {
    return this.contractingService.createRfi(req.authContext!, projectId, dto);
  }

  @RequirePermissions('contractingProjects')
  @Put('rfis/:id/answer')
  async answerRfi(@Param('id') id: string, @Body() dto: AnswerRfiDto, @Req() req: RequestWithAuth) {
    return this.contractingService.answerRfi(req.authContext!, id, dto);
  }

  // --------------------------------------------------------------------------
  // 9. Schedule Tasks (Gantt & WBS)
  // --------------------------------------------------------------------------

  @RequirePermissions('contractingProjects')
  @Get('projects/:projectId/tasks')
  async getScheduleTasks(@Param('projectId') projectId: string, @Req() req: RequestWithAuth) {
    return this.contractingService.getScheduleTasks(req.authContext!, projectId);
  }

  @RequirePermissions('contractingProjects')
  @Post('projects/:projectId/tasks')
  async createScheduleTask(
    @Param('projectId') projectId: string,
    @Body() dto: CreateScheduleTaskDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.contractingService.createScheduleTask(req.authContext!, projectId, dto);
  }

  @RequirePermissions('contractingProjects')
  @Put('tasks/:id')
  async updateScheduleTask(@Param('id') id: string, @Body() dto: UpdateScheduleTaskDto, @Req() req: RequestWithAuth) {
    return this.contractingService.updateScheduleTask(req.authContext!, id, dto);
  }

  @RequirePermissions('contractingProjects', 'canDelete')
  @Delete('tasks/:id')
  async deleteScheduleTask(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.contractingService.deleteScheduleTask(req.authContext!, id);
  }

  @RequirePermissions('contractingProjects')
  @Get('projects/:projectId/resource-loading')
  async getResourceLoadingHistogram(@Param('projectId') projectId: string, @Req() req: RequestWithAuth) {
    return this.contractingService.getResourceLoadingHistogram(req.authContext!, projectId);
  }

  // --------------------------------------------------------------------------
  // 10. Material Requisitions
  // --------------------------------------------------------------------------

  @RequirePermissions('contractingProjects')
  @Get('projects/:projectId/material-requisitions')
  async getMaterialRequisitions(@Param('projectId') projectId: string, @Req() req: RequestWithAuth) {
    return this.contractingService.getMaterialRequisitions(req.authContext!, projectId);
  }

  @RequirePermissions('contractingProjects')
  @Post('projects/:projectId/material-requisitions')
  async createMaterialRequisition(
    @Param('projectId') projectId: string,
    @Body() dto: CreateMaterialRequisitionDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.contractingService.createMaterialRequisition(req.authContext!, projectId, dto);
  }

  @RequirePermissions('contractingProjects', 'canDelete')
  @Delete('material-requisitions/:id')
  async deleteMaterialRequisition(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.contractingService.deleteMaterialRequisition(req.authContext!, id);
  }

  // --------------------------------------------------------------------------
  // 11. Master Price List
  // --------------------------------------------------------------------------

  @RequirePermissions('contractingBoq')
  @Get('price-list')
  async getMasterPriceList(
    @Query('itemType') itemType: string,
    @Query('category') category: string,
    @Query('search') search: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.contractingService.getMasterPriceList(req.authContext!, { itemType, category, search });
  }

  @RequirePermissions('contractingBoq')
  @Post('price-list')
  async createMasterPriceItem(@Body() dto: CreateMasterPriceItemDto, @Req() req: RequestWithAuth) {
    return this.contractingService.createMasterPriceItem(req.authContext!, dto);
  }

  @RequirePermissions('contractingBoq')
  @Put('price-list/:id')
  async updateMasterPriceItem(
    @Param('id') id: string,
    @Body() dto: UpdateMasterPriceItemDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.contractingService.updateMasterPriceItem(req.authContext!, id, dto);
  }

  @RequirePermissions('contractingBoq', 'canDelete')
  @Delete('price-list/:id')
  async deleteMasterPriceItem(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.contractingService.deleteMasterPriceItem(req.authContext!, id);
  }
}
