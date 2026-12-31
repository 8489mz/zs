import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Optional,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { VanSalesService } from './van-sales.service';
import { VanPreSalesService } from './services/van-pre-sales.service';
import {
  VanPromotionsService,
  UpdateFmcgPromotionDto,
  UpsertFmcgPromotionDto,
} from './services/van-promotions.service';
import { VanRoutesService } from './services/van-routes.service';
import { VanFieldExecutionService } from './services/van-field-execution.service';
import { VanTransferReviewService } from './services/van-transfer-review.service';
import { VanShortageCaseService } from './services/van-rep-financial-ledger/van-shortage-case.service';
import { VanShortageCorrectionService } from './services/van-rep-financial-ledger/van-shortage-correction.service';
import { RequireIdempotencyKey } from '../../core/idempotency/require-idempotency-key.decorator';
import { OwnerAlertPort } from '../../common/utils/owner-alert.port';
import { KYSELY_DB } from '../../database/database.constants';
import type { Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import { VanLoadReversalService } from './services/van-load-reversal.service';
import { VanPaymentReversalService } from './services/van-payment-reversal.service';
import { VanLateDiscountService } from './services/van-late-discount.service';
import { VanVehicleStockAdminService } from './services/van-vehicle-stock-admin.service';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { IdempotencyInterceptor } from '../../core/idempotency/idempotency.interceptor';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import { RequireAnyPermission, RequirePermissions } from '../../core/auth/decorators/permissions.decorator';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';
import { VanSalesAdminPreSalesTripsSlice } from './van-sales-admin/van-sales-admin-pre-sales-trips';
import { VanSalesAdminFleetSlice } from './van-sales-admin/van-sales-admin-fleet';
import { VanSalesAdminTargetsSlice } from './van-sales-admin/van-sales-admin-targets';
import { VanSalesAdminOpsSlice } from './van-sales-admin/van-sales-admin-ops';
import { VanSalesAdminPromotionsLedgerSlice } from './van-sales-admin/van-sales-admin-promotions-ledger';
import { ConsolidatePreSalesOrdersDto, ConvertPreSalesOrderDto } from './dto/van-pre-sales.dto';
import { DecideQuarantineResolutionDto, ResolveDeferredStockCountDto } from './dto/van-driver-orders.dto';
import {
  AddRepBonusOrCommissionDto,
  CorrectShortageAsTransferDto,
  LinkRepToEmployeeDto,
  AutoCreateEmployeeDto,
  MarkShortageUnderReviewDto,
  OptimizeSupervisorRouteDto,
  PushRepShortagesToPayrollDto,
  SettleRepFinancialItemDto,
  TogglePromotionActiveDto,
} from './dto/van-admin-ops.dto';
import { RecordAdminFuelLogDto, RecordAdminOilChangeDto, AssignVehicleDriverDto } from './dto/van-fleet.dto';
import {
  BulkAssignCustomerRoutesDto,
  SaveCommissionConfigDto,
  SetCustomerRouteScheduleDto,
  SetRepTargetDto,
  SettleRepCommissionDto,
} from './dto/van-targets.dto';
import {
  AssignRepDto,
  CreateAdminRequisitionDto,
  CreateVehicleDto,
  RejectWithReasonDto,
  GrantLateDiscountDto,
  ReclassifyFieldCollectionDto,
  ReverseFieldCollectionDto,
  ResolveVehicleStockCountDto,
  ReturnVehicleStockDto,
  ReviewRequisitionDto,
  SettleTripAdminDto,
  UpdateVehicleDto,
} from './dto/van-trips.dto';

@Controller(['api/van-sales/admin', 'api/v1/van-sales/admin'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('deliveryReps')
export class VanSalesAdminController {
  private readonly adminPreSalesTrips: VanSalesAdminPreSalesTripsSlice;
  private readonly adminFleet: VanSalesAdminFleetSlice;
  private readonly adminTargets: VanSalesAdminTargetsSlice;
  private readonly adminOps: VanSalesAdminOpsSlice;
  private readonly adminPromotionsLedger: VanSalesAdminPromotionsLedgerSlice;

  constructor(
    private readonly vanSalesService: VanSalesService,
    private readonly vanPreSalesService: VanPreSalesService,
    private readonly vanPromotionsService: VanPromotionsService,
    private readonly vanRoutesService: VanRoutesService,
    private readonly vanFieldExecutionService: VanFieldExecutionService,
    private readonly vanTransferReviewService: VanTransferReviewService,
    @Optional() private readonly vanLoadReversalService?: VanLoadReversalService,
    @Optional() private readonly vanPaymentReversalService?: VanPaymentReversalService,
    @Optional() private readonly vanLateDiscountService?: VanLateDiscountService,
    @Optional() private readonly vanVehicleStockAdminService?: VanVehicleStockAdminService,
    @Optional() private readonly vanShortageCaseService?: VanShortageCaseService,
    @Optional() private readonly vanShortageCorrectionService?: VanShortageCorrectionService,
    @Optional() private readonly ownerAlerts?: OwnerAlertPort,
    @Optional() @Inject(KYSELY_DB) private readonly db?: Kysely<Database>,
  ) {
    this.adminPreSalesTrips = new VanSalesAdminPreSalesTripsSlice(this.vanSalesService, this.vanPreSalesService);
    this.adminFleet = new VanSalesAdminFleetSlice(this.vanSalesService);
    this.adminTargets = new VanSalesAdminTargetsSlice(this.vanSalesService, this.vanRoutesService);
    this.adminOps = new VanSalesAdminOpsSlice(this.vanSalesService, this.vanTransferReviewService);
    this.adminPromotionsLedger = new VanSalesAdminPromotionsLedgerSlice(
      this.vanSalesService,
      this.vanPromotionsService,
      this.vanRoutesService,
      this.vanFieldExecutionService,
    );
  }

  @Get('pre-sales-orders')
  @RequirePermissions('deliveryRepsAdmin')
  async listPreSalesOrders(
    @Req() req: RequestWithAuth,
    @Query('repId') repId?: string,
    @Query('customerId') customerId?: string,
    @Query('status') status?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('search') search?: string,
  ) {
    return this.adminPreSalesTrips.listPreSalesOrders(req, repId, customerId, status, dateFrom, dateTo, search);
  }

  @Get('pre-sales-orders/:id')
  @RequirePermissions('deliveryRepsAdmin')
  async getPreSalesOrderDetails(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminPreSalesTrips.getPreSalesOrderDetails(req, id);
  }

  @Post('pre-sales-orders/:id/approve')
  @RequirePermissions('deliveryRepsAdmin')
  async approvePreSalesOrder(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminPreSalesTrips.approvePreSalesOrder(req, id);
  }

  @Post('pre-sales-orders/:id/reject')
  @RequirePermissions('deliveryRepsAdmin')
  async rejectPreSalesOrder(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body('reason') reason?: string,
  ) {
    return this.adminPreSalesTrips.rejectPreSalesOrder(req, id, reason);
  }

  @Post('pre-sales-orders/consolidate-requisition')
  @RequirePermissions('deliveryRepsAdmin')
  async consolidatePreSalesOrdersToRequisition(
    @Req() req: RequestWithAuth,
    @Body() body: ConsolidatePreSalesOrdersDto,
  ) {
    return this.adminPreSalesTrips.consolidatePreSalesOrdersToRequisition(req, body);
  }

  @Post('pre-sales-orders/:id/convert-invoice')
  @RequirePermissions('deliveryRepsAdmin')
  async convertPreSalesOrderToInvoice(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body?: ConvertPreSalesOrderDto,
  ) {
    return this.adminPreSalesTrips.convertPreSalesOrderToInvoice(req, id, body);
  }

  @Get('trips')
  @RequirePermissions('deliveryRepsAdmin')
  async listTrips(
    @Req() req: RequestWithAuth,
    @Query('repId') repId?: string,
    @Query('status') status?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
  ) {
    return this.adminPreSalesTrips.listTrips(req, repId, status, dateFrom, dateTo);
  }

  @Get('trips/:id')
  @RequirePermissions('deliveryRepsAdmin')
  async getTripDetails(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Query('page') page: string,
    @Query('pageSize') pageSize: string,
  ) {
    return this.adminPreSalesTrips.getTripDetails(req, id, page, pageSize);
  }

  @Post('trips/:id/settle')
  @RequirePermissions('deliveryRepsAdmin')
  @UseInterceptors(IdempotencyInterceptor)
  async settleTripAdmin(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: SettleTripAdminDto,
  ) {
    return this.adminPreSalesTrips.settleTripAdmin(req, id, body);
  }

  // Supervisor counts the pending cumulative vehicle count anytime,
  // same single logic the rep uses from his phone.
  @Post('reps/:repId/deferred-stock-count')
  @RequirePermissions('deliveryRepsAdmin')
  async resolveDeferredStockCountAdmin(
    @Req() req: RequestWithAuth,
    @Param('repId', ParseIntPipe) repId: number,
    @Body() body: ResolveDeferredStockCountDto,
  ) {
    const { tenantId, accountId } = requireTenantScope(req.authContext!);
    return this.vanSalesService.resolveDeferredStockCount(repId, tenantId, accountId, {
      ...body,
      actorUserId: req.authContext!.userId,
    });
  }

  @Get('vehicles')
  @RequirePermissions('deliveryRepsAdmin')
  async listVehicles(@Req() req: RequestWithAuth) {
    return this.adminFleet.listVehicles(req);
  }

  @Post('vehicles')
  @RequirePermissions('deliveryRepsAdmin')
  async createVehicle(@Req() req: RequestWithAuth, @Body() body: CreateVehicleDto) {
    return this.adminFleet.createVehicle(req, body);
  }

  @Put('vehicles/:id')
  @RequirePermissions('deliveryRepsAdmin')
  async updateVehicle(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: UpdateVehicleDto,
  ) {
    return this.adminFleet.updateVehicle(req, id, body);
  }

  @Post('vehicles/:id/assign')
  @RequirePermissions('deliveryRepsAdmin')
  async assignRep(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number, @Body() body: AssignRepDto) {
    return this.adminFleet.assignRep(req, id, body);
  }

  @Get('returns')
  @RequirePermissions('deliveryRepsAdmin')
  async listReturns(
    @Req() req: RequestWithAuth,
    @Query('status') status?: string,
    @Query('repId') repId?: string,
    @Query('tripId') tripId?: string,
    @Query('customerId') customerId?: string,
  ) {
    return this.adminFleet.listReturns(req, status, repId, tripId, customerId);
  }

  @Post('returns/:id/approve')
  @RequirePermissions('deliveryRepsAdmin')
  @UseInterceptors(IdempotencyInterceptor)
  async approveReturn(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminFleet.approveReturn(req, id);
  }

  @Post('returns/:id/reject')
  @RequirePermissions('deliveryRepsAdmin')
  @UseInterceptors(IdempotencyInterceptor)
  async rejectReturn(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: RejectWithReasonDto,
  ) {
    return this.adminFleet.rejectReturn(req, id, body);
  }

  // INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL: supervisor review queue
  // for pending damaged swaps — approval executes the stock moves +
  // journal, rejection moves nothing.
  @Get('damaged-swaps')
  @RequirePermissions('deliveryRepsAdmin')
  async listDamagedSwaps(
    @Req() req: RequestWithAuth,
    @Query('status') status?: string,
    @Query('repId') repId?: string,
    @Query('tripId') tripId?: string,
    @Query('customerId') customerId?: string,
  ) {
    return this.adminFleet.listDamagedSwaps(req, status, repId, tripId, customerId);
  }

  @Post('damaged-swaps/:id/approve')
  @RequirePermissions('deliveryRepsAdmin')
  async approveDamagedSwap(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminFleet.approveDamagedSwap(req, id);
  }

  @Post('damaged-swaps/:id/reject')
  @RequirePermissions('deliveryRepsAdmin')
  async rejectDamagedSwap(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: RejectWithReasonDto,
  ) {
    return this.adminFleet.rejectDamagedSwap(req, id, body);
  }

  @Get('available-products')
  @RequirePermissions('deliveryRepsAdmin')
  async getAdminAvailableProducts(@Req() req: RequestWithAuth, @Query('warehouseId') warehouseId?: string) {
    return this.adminFleet.getAdminAvailableProducts(req, warehouseId);
  }

  @Get('requisitions')
  @RequirePermissions('deliveryRepsAdmin')
  async listAdminRequisitions(
    @Req() req: RequestWithAuth,
    @Query('status') status?: string,
    @Query('repId') repId?: string,
  ) {
    return this.adminFleet.listAdminRequisitions(req, status, repId);
  }

  @Get('warehouses')
  @RequirePermissions('deliveryRepsAdmin')
  async listAdminWarehouses(@Req() req: RequestWithAuth) {
    return this.adminFleet.listAdminWarehouses(req);
  }

  @Post('requisitions')
  @RequirePermissions('deliveryRepsAdmin')
  async createAdminRequisition(@Req() req: RequestWithAuth, @Body() body: CreateAdminRequisitionDto) {
    return this.adminFleet.createAdminRequisition(req, body);
  }

  @Put('requisitions/:id/review')
  @RequirePermissions('deliveryRepsAdmin')
  async reviewRequisition(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: ReviewRequisitionDto,
  ) {
    return this.adminFleet.reviewRequisition(req, id, body);
  }

  @Post('requisitions/:id/dispatch')
  @RequirePermissions('deliveryRepsAdmin')
  async dispatchRequisition(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminFleet.dispatchRequisition(req, id);
  }

  @Post('requisitions/:id/reject')
  @RequirePermissions('deliveryRepsAdmin')
  async rejectRequisition(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: RejectWithReasonDto,
  ) {
    return this.adminFleet.rejectRequisition(req, id, body);
  }

  // INV-VAN-SUPERVISOR-VEHICLE-STOCK: vehicle stock, supervisor
  // morning count and direct return live inside إدارة الفان
  // (أذونات التحميل ← مخزن السيارة), never the sidebar locations.
  @Get('vehicle-stock')
  @RequirePermissions('deliveryRepsAdmin')
  async listVehicleStock(@Req() req: RequestWithAuth) {
    const { tenantId } = requireTenantScope(req.authContext!);
    if (!this.vanVehicleStockAdminService) throw new Error('VanVehicleStockAdminService is not wired');
    return this.vanVehicleStockAdminService.listVehicleStock(tenantId);
  }

  @Post('vehicle-stock/:repId/count')
  @RequirePermissions('deliveryRepsAdmin')
  async resolveVehicleStockCount(
    @Req() req: RequestWithAuth,
    @Param('repId', ParseIntPipe) repId: number,
    @Body() body: ResolveVehicleStockCountDto,
  ) {
    const { tenantId, accountId } = requireTenantScope(req.authContext!);
    return this.vanSalesService.resolveDeferredStockCount(repId, tenantId, accountId, {
      countedStock: body.countedStock,
      returnMode: body.returnMode,
      returnStock: body.returnStock,
      actorUserId: req.authContext!.userId ?? null,
    });
  }

  @Post('vehicle-stock/:repId/return')
  @RequirePermissions('deliveryRepsAdmin')
  async returnVehicleStock(
    @Req() req: RequestWithAuth,
    @Param('repId', ParseIntPipe) repId: number,
    @Body() body: ReturnVehicleStockDto,
  ) {
    const { tenantId, accountId } = requireTenantScope(req.authContext!);
    if (!this.vanVehicleStockAdminService) throw new Error('VanVehicleStockAdminService is not wired');
    return this.vanVehicleStockAdminService.returnVehicleStock(tenantId, accountId, repId, body, req.authContext!);
  }

  @Delete('requisitions/:id')
  @RequirePermissions('deliveryRepsAdmin')
  async deleteRequisition(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminFleet.deleteRequisition(req, id);
  }

  // Targets Management Endpoints
  @Get('targets')
  @RequirePermissions('deliveryRepsAdmin')
  async listRepTargets(@Req() req: RequestWithAuth, @Query('month') month?: string) {
    return this.adminTargets.listRepTargets(req, month);
  }

  @Post('targets')
  @RequirePermissions('deliveryRepsAdmin')
  async setRepTarget(@Req() req: RequestWithAuth, @Body() body: SetRepTargetDto) {
    return this.adminTargets.setRepTarget(req, body);
  }

  @Get('targets/commission-config')
  @RequirePermissions('deliveryRepsAdmin')
  async getCommissionConfig(@Req() req: RequestWithAuth) {
    return this.adminTargets.getCommissionConfig(req);
  }

  @Post('targets/commission-config')
  @RequirePermissions('deliveryRepsAdmin')
  async saveCommissionConfig(@Req() req: RequestWithAuth, @Body() body: SaveCommissionConfigDto) {
    return this.adminTargets.saveCommissionConfig(req, body);
  }

  @Post('targets/settle-commission')
  @RequirePermissions('deliveryRepsAdmin')
  @UseInterceptors(IdempotencyInterceptor)
  async settleRepCommission(@Req() req: RequestWithAuth, @Body() body: SettleRepCommissionDto) {
    return this.adminTargets.settleRepCommission(req, body);
  }

  @Get('kpis')
  @RequirePermissions('deliveryRepsAdmin')
  async getRouteKpis(
    @Req() req: RequestWithAuth,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
  ) {
    return this.adminTargets.getRouteKpis(req, dateFrom, dateTo);
  }

  @Get('field-visits')
  @RequirePermissions('deliveryRepsAdmin')
  async listFieldVisits(
    @Req() req: RequestWithAuth,
    @Query('repId') repId?: string,
    @Query('customerId') customerId?: string,
    @Query('visitType') visitType?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('tripId') tripId?: string,
  ) {
    return this.adminTargets.listFieldVisits(req, repId, customerId, visitType, dateFrom, dateTo, tripId);
  }

  @Get('customers/:id/location')
  @RequirePermissions('deliveryRepsAdmin')
  async getCustomerLocation(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminTargets.getCustomerLocation(req, id);
  }

  @Post('customers/:id/location/reset')
  @RequirePermissions('deliveryRepsAdmin')
  async resetCustomerLocation(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminTargets.resetCustomerLocation(req, id);
  }

  @Post('customers/:id/route-schedule')
  @RequirePermissions('deliveryRepsAdmin')
  async setCustomerRouteSchedule(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: SetCustomerRouteScheduleDto,
  ) {
    return this.adminTargets.setCustomerRouteSchedule(req, id, body);
  }

  @Get('supervisor/customer-routes')
  @RequirePermissions('deliveryRepsAdmin')
  async getSupervisorCustomerRoutes(
    @Req() req: RequestWithAuth,
    @Query('search') search?: string,
    @Query('repId') repId?: string,
    @Query('route') route?: string,
    @Query('unassignedOnly') unassignedOnly?: string,
  ) {
    return this.adminTargets.getSupervisorCustomerRoutes(req, search, repId, route, unassignedOnly);
  }

  @Post('supervisor/customer-routes/bulk-assign')
  @RequirePermissions('deliveryRepsAdmin')
  async bulkAssignCustomerRoutes(@Req() req: RequestWithAuth, @Body() body: BulkAssignCustomerRoutesDto) {
    return this.adminTargets.bulkAssignCustomerRoutes(req, body);
  }

  @Get('fuel-logs')
  @RequirePermissions('deliveryRepsAdmin')
  async listFuelLogs(
    @Req() req: RequestWithAuth,
    @Query('vehicleId') vehicleId?: string,
    @Query('repId') repId?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
  ) {
    return this.adminTargets.listFuelLogs(req, vehicleId, repId, dateFrom, dateTo);
  }

  @Post('fuel-logs')
  @RequirePermissions('deliveryRepsAdmin')
  async recordFuelLog(@Req() req: RequestWithAuth, @Body() body: RecordAdminFuelLogDto) {
    return this.adminTargets.recordFuelLog(req, body);
  }

  // Fleet Oil Changes Endpoints
  @Get('oil-changes')
  @RequirePermissions('deliveryRepsAdmin')
  async listOilChanges(@Req() req: RequestWithAuth, @Query('vehicleId') vehicleId?: string) {
    return this.adminOps.listOilChanges(req, vehicleId);
  }

  @Post('oil-changes')
  @RequirePermissions('deliveryRepsAdmin')
  async recordOilChange(@Req() req: RequestWithAuth, @Body() body: RecordAdminOilChangeDto) {
    return this.adminOps.recordOilChange(req, body);
  }

  @Get('maintenance-alerts')
  @RequirePermissions('deliveryRepsAdmin')
  async getMaintenanceAlerts(@Req() req: RequestWithAuth) {
    return this.adminOps.getMaintenanceAlerts(req);
  }

  @Get('vehicles/:id/drivers')
  @RequirePermissions('deliveryRepsAdmin')
  async listVehicleDrivers(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminOps.listVehicleDrivers(req, id);
  }

  @Post('vehicles/:id/drivers')
  @RequirePermissions('deliveryRepsAdmin')
  async assignVehicleDriver(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: AssignVehicleDriverDto,
  ) {
    return this.adminOps.assignVehicleDriver(req, id, body);
  }

  @Delete('vehicles/:id/drivers/:driverId')
  @RequirePermissions('deliveryRepsAdmin')
  async removeVehicleDriver(@Req() req: RequestWithAuth, @Param('driverId', ParseIntPipe) driverId: number) {
    return this.adminOps.removeVehicleDriver(req, driverId);
  }

  @Get('transfers')
  @RequirePermissions('deliveryRepsAdmin')
  async listAdminTransfers(
    @Req() req: RequestWithAuth,
    @Query('repId') repId?: string,
    @Query('status') status?: string,
  ) {
    return this.adminOps.listAdminTransfers(req, repId, status);
  }

  @Get('trips/:id/expenses')
  @RequirePermissions('deliveryRepsAdmin')
  async getAdminTripExpenses(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminOps.getAdminTripExpenses(req, id);
  }

  @Get('trips/:id/packaging')
  @RequirePermissions('deliveryRepsAdmin')
  async getAdminTripPackaging(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminOps.getAdminTripPackaging(req, id);
  }

  @Get('customers/:customerId/packaging')
  @RequirePermissions('deliveryRepsAdmin')
  async getAdminCustomerPackaging(@Req() req: RequestWithAuth, @Param('customerId', ParseIntPipe) customerId: number) {
    return this.adminOps.getAdminCustomerPackaging(req, customerId);
  }

  // Transfer-under-review (migration 0383): the accountant matches
  // pending non-cash van amounts against the bank/wallet statement.
  @Get('transfer-reviews')
  @RequireAnyPermission('deliveryRepsAdmin', 'accounting')
  async listPendingTransferReviews(
    @Req() req: RequestWithAuth,
    @Query('repId') repId?: string,
    @Query('tripId') tripId?: string,
    @Query('status') status?: string,
  ) {
    return this.adminOps.listPendingTransferReviews(req, repId, tripId, status);
  }

  @Post('transfer-reviews/:kind/:id/confirm')
  @RequireAnyPermission('deliveryRepsAdmin', 'accounting')
  @UseInterceptors(IdempotencyInterceptor)
  async confirmTransferReview(
    @Req() req: RequestWithAuth,
    @Param('kind') kind: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.adminOps.confirmTransferReview(req, kind, id);
  }

  @Get('fraud-radar/summary')
  @RequirePermissions('deliveryRepsAdmin')
  async getFraudRadarSummary(
    @Req() req: RequestWithAuth,
    @Query('days') days?: string,
    @Query('repId') repId?: string,
  ) {
    return this.adminOps.getFraudRadarSummary(req, days, repId);
  }

  @Get('fraud-radar/events')
  @RequirePermissions('deliveryRepsAdmin')
  async getFraudRadarEvents(
    @Req() req: RequestWithAuth,
    @Query('days') days?: string,
    @Query('repId') repId?: string,
    @Query('eventCode') eventCode?: string,
    @Query('limit') limit?: string,
  ) {
    return this.adminOps.getFraudRadarEvents(req, days, repId, eventCode, limit);
  }

  // =========================================================================
  // FMCG MIX & MATCH PROMOTIONS ADMIN
  // =========================================================================

  @Get('promotions')
  @RequirePermissions('deliveryRepsAdmin')
  async listAdminPromotions(
    @Req() req: RequestWithAuth,
    @Query('isActive') isActive?: string,
    @Query('promoType') promoType?: string,
  ) {
    return this.adminPromotionsLedger.listAdminPromotions(req, isActive, promoType);
  }

  @Post('promotions')
  @RequirePermissions('deliveryRepsAdmin')
  async createPromotion(@Req() req: RequestWithAuth, @Body() body: UpsertFmcgPromotionDto) {
    return this.adminPromotionsLedger.createPromotion(req, body);
  }

  @Put('promotions/:id')
  @RequirePermissions('deliveryRepsAdmin')
  async updatePromotion(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: UpdateFmcgPromotionDto,
  ) {
    return this.adminPromotionsLedger.updatePromotion(req, id, body);
  }

  @Delete('promotions/:id')
  @RequirePermissions('deliveryRepsAdmin')
  async deletePromotion(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.adminPromotionsLedger.deletePromotion(req, id);
  }

  @Patch('promotions/:id/toggle-active')
  @RequirePermissions('deliveryRepsAdmin')
  async togglePromotionActive(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: TogglePromotionActiveDto,
  ) {
    return this.adminPromotionsLedger.togglePromotionActive(req, id, body);
  }

  @Post('routes/optimize')
  @RequirePermissions('deliveryRepsAdmin')
  async optimizeSupervisorRoute(@Req() req: RequestWithAuth, @Body() body: OptimizeSupervisorRouteDto) {
    return this.adminPromotionsLedger.optimizeSupervisorRoute(req, body);
  }

  @Get('visits')
  @RequirePermissions('deliveryRepsAdmin')
  async listVisitsHistory(
    @Req() req: RequestWithAuth,
    @Query('tripId') tripId?: string,
    @Query('repId') repId?: string,
    @Query('customerId') customerId?: string,
    @Query('date') date?: string,
    @Query('noSaleOnly') noSaleOnly?: string,
    @Query('limit') limit?: string,
  ) {
    return this.adminPromotionsLedger.listVisitsHistory(req, tripId, repId, customerId, date, noSaleOnly, limit);
  }

  @Get('trade-surveys')
  @RequirePermissions('deliveryRepsAdmin')
  async listTradeSurveys(
    @Req() req: RequestWithAuth,
    @Query('tripId') tripId?: string,
    @Query('customerId') customerId?: string,
    @Query('surveyType') surveyType?: string,
  ) {
    return this.adminPromotionsLedger.listTradeSurveys(req, tripId, customerId, surveyType);
  }

  @Get('trips/:tripId/breadcrumbs')
  @RequirePermissions('deliveryRepsAdmin')
  async getLiveTripBreadcrumbs(@Req() req: RequestWithAuth, @Param('tripId', ParseIntPipe) tripId: number) {
    return this.adminPromotionsLedger.getLiveTripBreadcrumbs(req, tripId);
  }

  @Get('quarantine-resolutions')
  @RequirePermissions('deliveryRepsAdmin')
  async listQuarantineResolutions(@Req() req: RequestWithAuth, @Query('status') status?: string) {
    const { tenantId } = requireTenantScope(req.authContext!);
    return this.vanSalesService.listQuarantineResolutions(tenantId, status);
  }

  @Post('quarantine-resolutions/:id/decide')
  @RequirePermissions('deliveryRepsAdmin')
  async decideQuarantineResolution(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: DecideQuarantineResolutionDto,
  ) {
    const auth = req.authContext!;
    const { tenantId, accountId } = requireTenantScope(auth);
    return this.vanSalesService.decideQuarantineResolution(
      tenantId,
      accountId,
      id,
      body.decision === 'reject' ? 'reject' : 'confirm',
      String(body.reason || ''),
      { userId: auth.userId, username: auth.username },
    );
  }

  @Get('financial-ledger')
  @RequirePermissions('deliveryRepsAdmin')
  async getRepFinancialLedger(
    @Req() req: RequestWithAuth,
    @Query('repId') repId?: string,
    @Query('status') status?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
  ) {
    return this.adminPromotionsLedger.getRepFinancialLedger(req, repId, status, dateFrom, dateTo);
  }

  @Get('financial-ledger/waivers-audit')
  @RequireAnyPermission('deliveryRepsAdmin', 'accounting')
  async getWaiversAuditReport(
    @Req() req: RequestWithAuth,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('repId') repId?: string,
    @Query('onlySoloOverride') onlySoloOverride?: string,
  ) {
    const { tenantId } = requireTenantScope(req.authContext!);
    return this.vanShortageCaseService!.getWaiversAuditReport(tenantId, {
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      repId: repId ? Number(repId) : undefined,
      onlySoloOverride: onlySoloOverride === 'true',
    });
  }

  @Get('financial-ledger/:id/case')
  @RequireAnyPermission('deliveryRepsAdmin', 'accounting')
  async getShortageCase(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const auth = req.authContext!;
    const { tenantId } = requireTenantScope(auth);
    const includeAccounting =
      auth.role === 'super_admin' || auth.role === 'admin' || auth.permissions.includes('accounting');
    return this.vanShortageCaseService!.getShortageCase(tenantId, id, {
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
      includeAccounting,
    });
  }

  @Post('financial-ledger/:id/correct-as-transfer')
  @RequireAnyPermission('deliveryRepsAdmin', 'accounting')
  @UseInterceptors(IdempotencyInterceptor)
  @RequireIdempotencyKey()
  async correctShortageAsTransfer(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: CorrectShortageAsTransferDto,
  ) {
    const auth = req.authContext!;
    const { tenantId, accountId } = requireTenantScope(auth);
    return this.vanShortageCorrectionService!.correctShortageAsTransfer(tenantId, accountId, id, body, auth);
  }

  @Post('financial-ledger/:id/mark-under-review')
  @RequireAnyPermission('deliveryRepsAdmin', 'accounting')
  async markShortageUnderReview(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: MarkShortageUnderReviewDto,
  ) {
    const auth = req.authContext!;
    const { tenantId, accountId } = requireTenantScope(auth);
    return this.vanShortageCorrectionService!.markShortageUnderReview(tenantId, accountId, id, body, auth);
  }

  @Post('financial-ledger/:id/settle')
  @RequirePermissions('deliveryRepsAdmin')
  @UseInterceptors(IdempotencyInterceptor)
  async settleRepFinancialItem(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: SettleRepFinancialItemDto,
  ) {
    const result: any = await this.adminPromotionsLedger.settleRepFinancialItem(req, id, body);
    // Instant Owner Radar alert on high-value waivers, solo-admin overrides, or shared-PIN trips.
    if (body.method === 'waiver' && result?.status === 'waived' && this.ownerAlerts && this.db) {
      const { tenantId, accountId } = requireTenantScope(req.authContext!);
      const waiverAmount = Number(result.waiverAmount || 0);
      const shouldAlert =
        Boolean(result.soloOverrideUsed) || Boolean(result.settledWithSharedPin) || waiverAmount >= 500;
      if (shouldAlert) {
        const repId = Number(result.repId || 0);
        const repRow = repId
          ? await (this.db as any)
              .selectFrom('delivery_representatives')
              .select(['name'])
              .where('id', '=', repId)
              .where('tenant_id', '=', tenantId)
              .executeTakeFirst()
              .catch(() => null)
          : null;
        const repName = String(repRow?.name || (repId ? `مندوب #${repId}` : 'مندوب توزيع'));
        await this.ownerAlerts
          .enqueueVanRadar(this.db, {
            tenantId,
            accountId,
            eventCode: result.soloOverrideUsed
              ? 'REP_WAIVER_SOLO_ADMIN_OVERRIDE'
              : result.settledWithSharedPin
                ? 'REP_WAIVER_SHARED_PIN_TRIP'
                : 'REP_WAIVER_HIGH_VALUE',
            repId,
            repName,
            titleAr: result.soloOverrideUsed
              ? 'إعفاء عجز مندوب باعتماد منفرد'
              : result.settledWithSharedPin
                ? 'إعفاء عجز لرحلة مصفّاة برمز مشترك'
                : 'إعفاء عجز مندوب بمبلغ كبير',
            detailsAr: `تم إعفاء بند العجز #${id}${result.tripId ? ` (رحلة #${result.tripId})` : ''} للمندوب ${repName} بمبلغ ${waiverAmount} بواسطة ${req.authContext?.username || 'المشرف'}. السبب: ${body.reason || body.notes || '-'}`,
            amountInvolved: waiverAmount,
            wasBlocked: false,
            severity: result.soloOverrideUsed || waiverAmount >= 2000 ? 'critical' : 'high',
          })
          .catch(() => undefined);
      }
    }
    return result;
  }

  @Post('financial-ledger/push-to-payroll')
  @RequireAnyPermission('hrPayrollManage', 'accounting')
  async pushRepShortagesToPayroll(@Req() req: RequestWithAuth, @Body() body: PushRepShortagesToPayrollDto) {
    return this.adminPromotionsLedger.pushRepShortagesToPayroll(req, body);
  }

  @Post('financial-ledger/bonus')
  @RequirePermissions('deliveryRepsAdmin')
  async addRepBonusOrCommission(@Req() req: RequestWithAuth, @Body() body: AddRepBonusOrCommissionDto) {
    return this.adminPromotionsLedger.addRepBonusOrCommission(req, body);
  }

  @Post('financial-ledger/link-employee')
  @RequirePermissions('deliveryRepsAdmin')
  async linkRepToEmployee(@Req() req: RequestWithAuth, @Body() body: LinkRepToEmployeeDto) {
    return this.adminPromotionsLedger.linkRepToEmployee(req, body);
  }

  @Get('financial-ledger/candidate-employees')
  @RequirePermissions('deliveryRepsAdmin')
  async listCandidateEmployees(@Req() req: RequestWithAuth) {
    return this.adminPromotionsLedger.listCandidateEmployees(req);
  }

  // INV-VAN-PAYMENT-REVERSAL-AUDIT: supervisor-only payment reversal
  // (password + mandatory reason in the service) and the one
  // reversals list (cancelled invoices / approved returns /
  // reversed collections) with filters.
  @Get('reversals')
  @RequirePermissions('deliveryRepsAdmin')
  async listReversals(
    @Req() req: RequestWithAuth,
    @Query('type') type?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('rep') rep?: string,
    @Query('customer') customer?: string,
    @Query('actor') actor?: string,
  ) {
    const { tenantId } = requireTenantScope(req.authContext!);
    if (!this.vanPaymentReversalService) throw new Error('VanPaymentReversalService is not wired');
    const [items, collections, monthlyCounts, invoices] = await Promise.all([
      this.vanPaymentReversalService.listReversals(tenantId, { type, from, to, rep, customer, actor }),
      this.vanPaymentReversalService.listReversibleCollections(tenantId),
      this.vanPaymentReversalService.monthlyReversalCounts(tenantId),
      this.vanLateDiscountService ? this.vanLateDiscountService.listDiscountableInvoices(tenantId) : [],
    ]);
    return { items, collections, monthlyCounts, invoices };
  }

  @Post('collections/:id/reverse')
  @RequirePermissions('deliveryRepsAdmin')
  async reverseFieldCollection(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: ReverseFieldCollectionDto,
  ) {
    const { tenantId, accountId } = requireTenantScope(req.authContext!);
    if (!this.vanPaymentReversalService) throw new Error('VanPaymentReversalService is not wired');
    return this.vanPaymentReversalService.reverseFieldCollection(tenantId, accountId, id, body, req.authContext!);
  }

  @Post('collections/:id/reclassify-channel')
  @RequirePermissions('deliveryRepsAdmin')
  async reclassifyFieldCollectionChannel(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: ReclassifyFieldCollectionDto,
  ) {
    const { tenantId, accountId } = requireTenantScope(req.authContext!);
    if (!this.vanPaymentReversalService) throw new Error('VanPaymentReversalService is not wired');
    return this.vanPaymentReversalService.reclassifyFieldCollectionChannel(
      tenantId,
      accountId,
      id,
      body,
      req.authContext!,
    );
  }

  @Post('invoices/:id/reclassify-channel')
  @RequirePermissions('deliveryRepsAdmin')
  async reclassifyFieldSaleChannel(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: ReclassifyFieldCollectionDto,
  ) {
    const { tenantId, accountId } = requireTenantScope(req.authContext!);
    if (!this.vanPaymentReversalService) throw new Error('VanPaymentReversalService is not wired');
    return this.vanPaymentReversalService.reclassifyFieldSaleChannel(tenantId, accountId, id, body, req.authContext!);
  }

  // INV-VAN-LATE-DISCOUNT-ADJUSTMENT: supervisor grants the missed
  // discount on a posted open-trip invoice (password + mandatory
  // reason in the service); the invoice itself is never edited.
  @Post('invoices/:id/late-discount')
  @RequirePermissions('deliveryRepsAdmin')
  async grantLateDiscount(
    @Req() req: RequestWithAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: GrantLateDiscountDto,
  ) {
    const { tenantId, accountId } = requireTenantScope(req.authContext!);
    if (!this.vanLateDiscountService) throw new Error('VanLateDiscountService is not wired');
    return this.vanLateDiscountService.grantLateDiscount(tenantId, accountId, id, body, req.authContext!);
  }

  @Post('financial-ledger/auto-create-employee')
  @RequirePermissions('deliveryRepsAdmin')
  async autoCreateEmployee(@Req() req: RequestWithAuth, @Body() body: AutoCreateEmployeeDto) {
    return this.adminPromotionsLedger.autoCreateEmployee(req, body);
  }
}
