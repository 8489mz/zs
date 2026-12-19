import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { MaritimeFreightService } from './maritime-freight.service';
import { MaritimeCustomerPortalService } from './maritime-customer-portal.service';
import { MaritimeMailService } from './maritime-mail.service';
import { IdempotencyInterceptor } from '../../core/idempotency/idempotency.interceptor';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';
import { RequireAnyPermission, RequirePermissions } from '../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { CreateMaritimeInquiryDto } from './dto/create-inquiry.dto';
import { CreateMaritimeRfqDto } from './dto/create-rfq.dto';
import { SubmitMaritimeBidDto } from './dto/submit-bid.dto';
import { CreateMaritimeQuotationDto } from './dto/create-quotation.dto';
import { CreateMaritimeJobDto } from './dto/create-job.dto';
import { UpdateMaritimeContainerDto } from './dto/update-container.dto';
import { CreateRateCardDto, UpdateRateCardStatusDto } from './dto/rate-card.dto';
import {
  CreateCustomsDeclarationDto,
  CreateCustomsDeclarationItemDto,
  UpdateCustomsDeclarationStatusDto,
} from './dto/customs-declaration.dto';
import { CreateCargoInsuranceDto, UpdateCargoInsuranceDto, ClaimCargoInsuranceDto } from './dto/cargo-insurance.dto';
import { CreateWarehouseReceiptDto, ReleaseWarehouseReceiptDto } from './dto/warehouse-receipt.dto';
import { UpdateJobChargesDto } from './dto/itemized-charges.dto';
import { CreateJobDocumentDto } from './dto/job-document.dto';
import { CreateAgentSettlementDto, UpdateAgentSettlementStatusDto } from './dto/agent-settlement.dto';
import { ReleaseDeliveryOrderDto } from './dto/release-delivery-order.dto';
import { CreateInlandTruckingTripDto, UpdateInlandTruckingTripStatusDto } from './dto/inland-trucking.dto';
import { CarrierTrackingEventDto, CarrierTrackingSyncDto } from './dto/carrier-tracking.dto';
import {
  CreatePortDto,
  CreateShippingLineDto,
  ImportCarriersBulkDto,
  SetCustomerPortalPinDto,
  UpdateShippingLineDto,
} from './dto/freight-master-data.dto';
import {
  CreateConsolidationSubJobDto,
  CreateContainerDto,
  DispatchRfqEmailsDto,
  ParseBookingTextDto,
  ParseEmailTextDto,
  UpdateJobDto,
} from './dto/freight-jobs.dto';
import {
  CreateCarrierDisputeDto,
  CreateCarrierInvoiceDto,
  IssueJobSalesInvoiceDto,
  OverrideCarrierInvoiceDto,
  PreviewCarrierInvoiceAuditDto,
  RecordJobExpenseVoucherDto,
  ResolveCarrierDisputeDto,
  SettleJobFromBalanceDto,
} from './dto/freight-money.dto';
import { SaveMailSettingsDto, SavePipelineSettingsDto, TestMailConnectionDto } from './dto/freight-settings.dto';
import { DcsaMilestoneKey, ShipmentMilestoneKey } from './maritime-freight.types';

// Core Pack 1 (route-permission lock): NO class-level
// @AllowAuthenticated here. Every route carries its own
// @RequirePermissions/@RequireAnyPermission using the existing
// vertical keys; financial/posting/payment/retention/PIN routes
// additionally require the strongest existing key for the act
// ('accounting' for books, 'canManageSettings' for credentials/PIN,
// 'canDelete' for destructive deletes, 'canViewProfit' for profit
// reads). Pinned by test/critical/route-permission-guard.spec.ts.
@Controller(['maritime-freight', 'api/maritime-freight', 'api/v1/maritime-freight'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('maritime_freight')
export class MaritimeFreightController {
  constructor(
    private readonly freightService: MaritimeFreightService,
    private readonly mailService: MaritimeMailService,
    private readonly portalService: MaritimeCustomerPortalService,
  ) {}

  // Staff-only: set/rotate a freight customer's portal PIN (stored hashed).
  // Guarded by the same staff session auth as every other action in this
  // controller (SessionAuthGuard + PermissionsGuard + maritime_freight
  // feature); the public portal controller stays unauthenticated.
  // INV-FREIGHT-PORTAL-PIN-HASHED.
  @RequirePermissions('maritimeJobs', 'canManageSettings')
  @Put('customers/:id/portal-pin')
  async setCustomerPortalPin(
    @Param('id') id: string,
    @Body() body: SetCustomerPortalPinDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.portalService.setCustomerPortalPin(req.authContext!, Number(id), String(body?.pinCode || ''));
  }

  // 0. Aggregated Metrics & Tab Badges
  @RequireAnyPermission(
    'maritimeJobs',
    'maritimeContainers',
    'maritimeInquiries',
    'maritimeQuotations',
    'maritimeRfqs',
    'maritimePolicies',
  )
  @Get('counts')
  async getCounts(@Req() req: RequestWithAuth) {
    return this.freightService.getCounts(req.authContext!);
  }

  // 1. Ports Master Data
  @RequireAnyPermission('maritimePolicies', 'maritimeJobs', 'maritimeQuotations', 'maritimeRfqs')
  @Get('ports')
  async getPorts(@Req() req: RequestWithAuth) {
    return this.freightService.getPorts(req.authContext!);
  }

  @RequirePermissions('maritimePolicies')
  @Post('ports')
  async createPort(@Body() body: CreatePortDto, @Req() req: RequestWithAuth) {
    return this.freightService.createPort(req.authContext!, body);
  }

  // 2. Shipping Lines & Freight Partners Master Data
  @RequireAnyPermission('maritimePolicies', 'maritimeJobs', 'maritimeQuotations', 'maritimeRfqs')
  @Get('shipping-lines')
  async getShippingLines(
    @Query('carrierType') carrierType: string,
    @Query('tradeLane') tradeLane: string,
    @Query('countryCode') countryCode: string,
    @Query('search') search: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.getShippingLines(req.authContext!, { carrierType, tradeLane, countryCode, search });
  }

  @RequirePermissions('maritimePolicies')
  @Post('shipping-lines')
  async createShippingLine(@Body() body: CreateShippingLineDto, @Req() req: RequestWithAuth) {
    return this.freightService.createShippingLine(req.authContext!, body);
  }

  @RequirePermissions('maritimePolicies')
  @Patch('shipping-lines/:id')
  async updateShippingLine(@Param('id') id: string, @Body() body: UpdateShippingLineDto, @Req() req: RequestWithAuth) {
    return this.freightService.updateShippingLine(req.authContext!, id, body);
  }

  @RequirePermissions('maritimePolicies', 'canDelete')
  @Delete('shipping-lines/:id')
  async deleteShippingLine(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.deleteShippingLine(req.authContext!, id);
  }

  @RequirePermissions('maritimePolicies', 'canManageSettings')
  @Post('master-data/seed-defaults')
  async seedDefaultMasterData(@Req() req: RequestWithAuth) {
    return this.freightService.seedDefaultMasterData(req.authContext!);
  }

  @RequireAnyPermission(
    'maritimePolicies',
    'maritimeJobs',
    'maritimeQuotations',
    'maritimeRfqs',
    'maritimeInquiries',
    'maritimeContainers',
  )
  @Get('reference-data')
  async getReferenceData() {
    return this.freightService.getReferenceData();
  }

  @RequirePermissions('maritimePolicies')
  @Post('shipping-lines/import-bulk')
  async importCarriersBulk(@Body() body: ImportCarriersBulkDto, @Req() req: RequestWithAuth) {
    return this.freightService.importCarriersBulk(req.authContext!, body.items);
  }

  // 3. Maritime RFQs
  @RequirePermissions('maritimeRfqs')
  @Post('rfqs')
  async createRfq(@Body() dto: CreateMaritimeRfqDto, @Req() req: RequestWithAuth) {
    return this.freightService.createRfq(req.authContext!, dto);
  }

  @RequirePermissions('maritimeRfqs')
  @Get('rfqs')
  async getRfqs(@Query('status') status: string, @Query('search') search: string, @Req() req: RequestWithAuth) {
    return this.freightService.getRfqs(req.authContext!, { status, search });
  }

  @RequirePermissions('maritimeRfqs')
  @Get('rfqs/:id')
  async getRfqById(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.getRfqById(req.authContext!, id);
  }

  @RequirePermissions('maritimeRfqs')
  @Post('rfqs/:id/dispatch-emails')
  async dispatchEmails(@Param('id') id: string, @Body() body: DispatchRfqEmailsDto, @Req() req: RequestWithAuth) {
    return this.freightService.dispatchRfqEmails(req.authContext!, id, body?.targetLineIds);
  }

  // 4. Bids Management
  @RequirePermissions('maritimeRfqs')
  @Post('bids')
  async submitBid(@Body() dto: SubmitMaritimeBidDto, @Req() req: RequestWithAuth) {
    return this.freightService.submitBid(req.authContext!, dto);
  }

  @RequirePermissions('maritimeRfqs')
  @Post('bids/:id/award')
  async awardBid(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.awardBid(req.authContext!, id);
  }

  @RequirePermissions('maritimeRfqs')
  @Post('parse-email-text')
  parseEmailText(@Body() body: ParseEmailTextDto) {
    const raw = typeof body === 'string' ? body : body?.text || body?.rawText || '';
    return this.freightService.parseCarrierEmailText(raw);
  }

  @RequirePermissions('maritimeJobs')
  @Post('jobs/parse-booking-text')
  parseBookingText(@Body() body: ParseBookingTextDto) {
    const raw = typeof body === 'string' ? body : body?.text || body?.rawText || '';
    return this.freightService.parseCarrierBookingText(raw);
  }

  // 5. Client Quotations
  @RequirePermissions('maritimeQuotations')
  @Post('quotations')
  async createQuotation(@Body() dto: CreateMaritimeQuotationDto, @Req() req: RequestWithAuth) {
    return this.freightService.createQuotation(req.authContext!, dto);
  }

  @RequirePermissions('maritimeQuotations')
  @Get('quotations')
  async getQuotations(@Query('status') status: string, @Query('search') search: string, @Req() req: RequestWithAuth) {
    return this.freightService.getQuotations(req.authContext!, { status, search });
  }

  @RequirePermissions('maritimeQuotations')
  @Put('quotations/:id/status')
  async updateQuotationStatus(
    @Param('id') id: string,
    @Body('status') status: 'approved' | 'rejected' | 'sent',
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.updateQuotationStatus(req.authContext!, id, status);
  }

  // 6. Shipment Jobs
  @RequirePermissions('maritimeJobs')
  @Post('jobs')
  async createJob(@Body() dto: CreateMaritimeJobDto, @Req() req: RequestWithAuth) {
    return this.freightService.createJob(req.authContext!, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Get('jobs')
  async getJobs(
    @Query('status') status: string,
    @Query('search') search: string,
    @Query('milestone') milestone: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.getJobs(req.authContext!, { status, search, milestone });
  }

  @RequirePermissions('maritimeJobs')
  @Get('jobs/:id')
  async getJobById(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.getJobById(req.authContext!, id);
  }

  @RequirePermissions('maritimeJobs')
  @Put('jobs/:id')
  async updateJob(@Param('id') id: string, @Body() body: UpdateJobDto, @Req() req: RequestWithAuth) {
    return this.freightService.updateJob(req.authContext!, id, body);
  }

  @RequirePermissions('maritimeJobs')
  @Post('jobs/:id/milestones')
  async addMilestone(
    @Param('id') id: string,
    @Body('milestoneKey') milestoneKey: ShipmentMilestoneKey,
    @Body('notes') notes: string,
    @Body('location') location: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.addJobMilestone(req.authContext!, id, milestoneKey, notes, location);
  }

  @RequirePermissions('maritimeJobs')
  @Post('jobs/:id/release-do')
  async releaseDeliveryOrder(
    @Param('id') id: string,
    @Body() body: ReleaseDeliveryOrderDto | undefined,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.releaseDeliveryOrder(req.authContext!, id, body);
  }

  @RequirePermissions('maritimeJobs')
  @Get('jobs/:id/whatsapp-alert')
  async getJobMilestoneWhatsApp(
    @Param('id') id: string,
    @Query('milestone') milestoneKey: ShipmentMilestoneKey,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.getMilestoneWhatsAppMessage(req.authContext!, id, milestoneKey);
  }

  @RequirePermissions('maritimeJobs')
  @Post('jobs/:id/send-whatsapp')
  async sendJobMilestoneWhatsApp(
    @Param('id') id: string,
    @Body('milestone') milestoneKey: ShipmentMilestoneKey,
    @Body('phone') phone: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.sendMilestoneWhatsApp(req.authContext!, id, milestoneKey, phone);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('jobs/:id/issue-invoice')
  async issueJobSalesInvoice(
    @Param('id') id: string,
    @Body() body: IssueJobSalesInvoiceDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.issueJobSalesInvoice(req.authContext!, id, body);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('jobs/:id/record-expense')
  async recordJobExpenseVoucher(
    @Param('id') id: string,
    @Body() body: RecordJobExpenseVoucherDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.recordJobExpenseVoucher(req.authContext!, id, body);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Get('jobs/:id/financial-ledger')
  async getJobFinancialLedger(
    @Param('id') id: string,
    @Query('page') page: string,
    @Query('pageSize') pageSize: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.getJobFinancialLedger(req.authContext!, id, {
      page: Number(page),
      pageSize: Number(pageSize),
    });
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('jobs/:id/settle-from-balance')
  async settleJobFromBalance(
    @Param('id') id: string,
    @Body() body: SettleJobFromBalanceDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.settleJobFromCustomerBalance(req.authContext!, id, body);
  }

  @RequirePermissions('maritimeJobs')
  @Get('customers/:customerId/active-jobs')
  async getCustomerActiveJobs(@Param('customerId') customerId: string, @Req() req: RequestWithAuth) {
    return this.freightService.getCustomerActiveJobs(req.authContext!, customerId);
  }

  // 7. Containers & Demurrage Radar
  @RequirePermissions('maritimeContainers')
  @Get('containers')
  async getContainers(
    @Query('overdueOnly') overdueOnly: string,
    @Query('depositHeldOnly') depositHeldOnly: string,
    @Query('search') search: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.getContainers(req.authContext!, {
      overdueOnly: overdueOnly === 'true',
      depositHeldOnly: depositHeldOnly === 'true',
      search,
    });
  }

  @RequirePermissions('maritimeContainers')
  @Post('containers')
  async createContainer(@Body() body: CreateContainerDto, @Req() req: RequestWithAuth) {
    return this.freightService.createContainer(req.authContext!, body);
  }

  @RequirePermissions('maritimeContainers')
  @Put('containers/:id')
  async updateContainer(@Param('id') id: string, @Body() dto: UpdateMaritimeContainerDto, @Req() req: RequestWithAuth) {
    return this.freightService.updateContainer(req.authContext!, id, dto);
  }

  // 8. Client Freight Inquiries Engine
  @RequirePermissions('maritimeInquiries')
  @Post('inquiries')
  async createInquiry(@Body() dto: CreateMaritimeInquiryDto, @Req() req: RequestWithAuth) {
    return this.freightService.createInquiry(req.authContext!, dto);
  }

  @RequirePermissions('maritimeInquiries')
  @Get('inquiries')
  async getInquiries(@Query('status') status: string, @Query('search') search: string, @Req() req: RequestWithAuth) {
    return this.freightService.getInquiries(req.authContext!, { status, search });
  }

  @RequirePermissions('maritimeInquiries')
  @Get('inquiries/:id')
  async getInquiryById(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.getInquiryById(req.authContext!, id);
  }

  @RequirePermissions('maritimeInquiries')
  @Post('inquiries/:id/convert-to-rfq')
  async convertInquiryToRfq(
    @Param('id') id: string,
    @Body('targetLineIds') targetLineIds: number[],
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.convertInquiryToRfq(req.authContext!, id, targetLineIds);
  }

  @RequirePermissions('maritimeQuotations')
  @Post('quotations/:id/convert-to-job')
  async autoConvertQuotationToJob(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.autoConvertQuotationToJob(req.authContext!, id);
  }

  // 9. Tenant Mail & Automation Settings (Outlook / IMAP / SMTP)
  @RequirePermissions('maritimePolicies', 'canManageSettings')
  @Get('mail-settings')
  async getMailSettings(@Req() req: RequestWithAuth) {
    return this.mailService.getMailSettings(req.authContext!);
  }

  @RequirePermissions('maritimePolicies', 'canManageSettings')
  @Post('mail-settings')
  async saveMailSettings(@Body() dto: SaveMailSettingsDto, @Req() req: RequestWithAuth) {
    return this.mailService.saveMailSettings(req.authContext!, dto);
  }

  @RequirePermissions('maritimePolicies', 'canManageSettings')
  @Post('mail-settings/test')
  async testMailConnection(@Body() dto: TestMailConnectionDto, @Req() req: RequestWithAuth) {
    return this.mailService.testConnection(req.authContext!, dto);
  }

  @RequirePermissions('maritimePolicies', 'canManageSettings')
  @Post('mail-settings/send-test')
  async sendTestEmail(@Body('email') email: string, @Req() req: RequestWithAuth) {
    return this.mailService.sendTestEmail(req.authContext!, email);
  }

  @RequirePermissions('maritimePolicies', 'canManageSettings')
  @Post('mail-settings/sync-bids')
  async syncInboundBids(@Req() req: RequestWithAuth) {
    return this.mailService.syncInboundBids(req.authContext!, (text) =>
      this.freightService.parseCarrierEmailText(text),
    );
  }

  // 10. Automation Pipeline & Margin Rules Settings
  @RequirePermissions('maritimePolicies')
  @Get('pipeline-settings')
  async getPipelineSettings(@Req() req: RequestWithAuth) {
    return this.freightService.getPipelineSettings(req.authContext!);
  }

  @RequirePermissions('maritimePolicies', 'canManageSettings')
  @Post('pipeline-settings')
  async savePipelineSettings(@Body() dto: SavePipelineSettingsDto, @Req() req: RequestWithAuth) {
    return this.freightService.savePipelineSettings(req.authContext!, dto);
  }

  @RequirePermissions('maritimePolicies')
  @Post('pipeline/trigger')
  async triggerPipeline(@Req() req: RequestWithAuth) {
    return this.freightService.processAutomatedPipelineForTenant(req.authContext!);
  }

  // --------------------------------------------------------------------------
  // Rate Management (Contract/Tariff Rate Cards)
  // --------------------------------------------------------------------------

  @RequireAnyPermission('maritimeRfqs', 'maritimeQuotations', 'maritimeJobs', 'maritimePolicies')
  @Get('rate-cards')
  async listRateCards(
    @Query('polCode') polCode: string | undefined,
    @Query('podCode') podCode: string | undefined,
    @Query('containerType') containerType: string | undefined,
    @Query('status') status: string | undefined,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.listRateCards(req.authContext!, { polCode, podCode, containerType, status });
  }

  @RequireAnyPermission('maritimeRfqs', 'maritimeQuotations', 'maritimeJobs', 'maritimePolicies')
  @Get('rate-cards/best')
  async findBestRate(
    @Query('polCode') polCode: string,
    @Query('podCode') podCode: string,
    @Query('containerType') containerType: string | undefined,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.findBestRate(req.authContext!, polCode, podCode, containerType);
  }

  @RequireAnyPermission('maritimeRfqs', 'maritimePolicies')
  @Post('rate-cards')
  async createRateCard(@Body() dto: CreateRateCardDto, @Req() req: RequestWithAuth) {
    return this.freightService.createRateCard(req.authContext!, dto);
  }

  @RequireAnyPermission('maritimeRfqs', 'maritimePolicies')
  @Post('bids/:id/save-as-rate-card')
  async createRateCardFromBid(
    @Param('id') id: string,
    @Body('validUntil') validUntil: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.createRateCardFromBid(req.authContext!, id, validUntil);
  }

  @RequireAnyPermission('maritimeRfqs', 'maritimePolicies')
  @Put('rate-cards/:id/status')
  async updateRateCardStatus(
    @Param('id') id: string,
    @Body() dto: UpdateRateCardStatusDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.updateRateCardStatus(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimePolicies', 'canDelete')
  @Delete('rate-cards/:id')
  async deleteRateCard(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.deleteRateCard(req.authContext!, id);
  }

  // --------------------------------------------------------------------------
  // Customs Declarations (HS Codes & Duty Tracking)
  // --------------------------------------------------------------------------

  @RequirePermissions('maritimeJobs')
  @Get('jobs/:jobId/customs-declarations')
  async listCustomsDeclarations(@Param('jobId') jobId: string, @Req() req: RequestWithAuth) {
    return this.freightService.listCustomsDeclarations(req.authContext!, jobId);
  }

  @RequirePermissions('maritimeJobs')
  @Get('customs-declarations/:id')
  async getCustomsDeclarationDetail(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.getCustomsDeclarationDetail(req.authContext!, id);
  }

  @RequirePermissions('maritimeJobs')
  @Post('jobs/:jobId/customs-declarations')
  async createCustomsDeclaration(
    @Param('jobId') jobId: string,
    @Body() dto: CreateCustomsDeclarationDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.createCustomsDeclaration(req.authContext!, jobId, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Post('customs-declarations/:id/items')
  async addCustomsDeclarationItem(
    @Param('id') id: string,
    @Body() dto: CreateCustomsDeclarationItemDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.addCustomsDeclarationItem(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Put('customs-declarations/:id/status')
  async updateCustomsDeclarationStatus(
    @Param('id') id: string,
    @Body() dto: UpdateCustomsDeclarationStatusDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.updateCustomsDeclarationStatus(req.authContext!, id, dto);
  }

  // --------------------------------------------------------------------------
  // Freight Audit & Carrier Invoices (Reconciliation against Rate Cards)
  // --------------------------------------------------------------------------

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('jobs/:jobId/carrier-invoices/preview')
  async previewCarrierInvoiceAudit(
    @Param('jobId') jobId: string,
    @Body() dto: PreviewCarrierInvoiceAuditDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.previewCarrierInvoiceAudit(req.authContext!, jobId, dto);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Get('carrier-invoices')
  async listAllCarrierInvoices(
    @Query('auditStatus') auditStatus: string,
    @Query('shippingLineId') shippingLineId: string,
    @Query('search') search: string,
    @Query('page') page: string,
    @Query('pageSize') pageSize: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.listAllCarrierInvoices(req.authContext!, {
      auditStatus,
      shippingLineId,
      search,
      page: page ? Number(page) : 1,
      pageSize: pageSize ? Number(pageSize) : 50,
    });
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Get('jobs/:jobId/carrier-invoices')
  async listJobCarrierInvoices(@Param('jobId') jobId: string, @Req() req: RequestWithAuth) {
    return this.freightService.listJobCarrierInvoices(req.authContext!, jobId);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('jobs/:jobId/carrier-invoices')
  async createCarrierInvoice(
    @Param('jobId') jobId: string,
    @Body() dto: CreateCarrierInvoiceDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.createCarrierInvoice(req.authContext!, jobId, dto);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('carrier-invoices/:id/override')
  async overrideCarrierInvoice(
    @Param('id') id: string,
    @Body() dto: OverrideCarrierInvoiceDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.overrideCarrierInvoice(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('carrier-invoices/:id/dispute')
  async createCarrierDispute(
    @Param('id') id: string,
    @Body() dto: CreateCarrierDisputeDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.createCarrierDispute(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('carrier-disputes/:id/resolve')
  async resolveCarrierDispute(
    @Param('id') id: string,
    @Body() dto: ResolveCarrierDisputeDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.resolveCarrierDispute(req.authContext!, id, dto);
  }

  // --------------------------------------------------------------------------
  // Cargo Insurance Policies & Claims
  // --------------------------------------------------------------------------
  @RequirePermissions('maritimeJobs')
  @Post('jobs/:jobId/insurances')
  async createCargoInsurance(
    @Param('jobId') jobId: string,
    @Body() dto: CreateCargoInsuranceDto,
    @Req() req: RequestWithAuth,
  ) {
    dto.jobId = jobId;
    return this.freightService.createCargoInsurance(req.authContext!, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Patch('insurances/:id')
  async updateCargoInsurance(
    @Param('id') id: string,
    @Body() dto: UpdateCargoInsuranceDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.updateCargoInsurance(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('insurances/:id/claim')
  async claimCargoInsurance(@Param('id') id: string, @Body() dto: ClaimCargoInsuranceDto, @Req() req: RequestWithAuth) {
    return this.freightService.claimCargoInsurance(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Get('jobs/:jobId/insurances')
  async getJobInsurances(@Param('jobId') jobId: string, @Req() req: RequestWithAuth) {
    return this.freightService.getJobInsurances(req.authContext!, jobId);
  }

  // --------------------------------------------------------------------------
  // Transit & Bonded Warehouse Intake / Receipts
  // --------------------------------------------------------------------------
  @RequirePermissions('maritimeJobs')
  @Post('jobs/:jobId/warehouse-receipts')
  async createWarehouseReceipt(
    @Param('jobId') jobId: string,
    @Body() dto: CreateWarehouseReceiptDto,
    @Req() req: RequestWithAuth,
  ) {
    dto.jobId = jobId;
    return this.freightService.createWarehouseReceipt(req.authContext!, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Post('warehouse-receipts/:id/release')
  async releaseWarehouseReceipt(
    @Param('id') id: string,
    @Body() dto: ReleaseWarehouseReceiptDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.releaseWarehouseReceipt(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Get('jobs/:jobId/warehouse-receipts')
  async getJobWarehouseReceipts(@Param('jobId') jobId: string, @Req() req: RequestWithAuth) {
    return this.freightService.getJobWarehouseReceipts(req.authContext!, jobId);
  }

  @RequirePermissions('maritimeJobs')
  @Get('warehouse-receipts')
  async getWarehouseReceipts(
    @Query('status') status: string,
    @Query('search') search: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.getWarehouseReceipts(req.authContext!, { status, search });
  }

  // --------------------------------------------------------------------------
  // Itemized Charges & Multi-Currency ROE
  // --------------------------------------------------------------------------
  @RequirePermissions('maritimeQuotations')
  @Get('quotations/:id/charges')
  async getQuotationCharges(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.getQuotationCharges(req.authContext!, id);
  }

  @RequirePermissions('maritimeJobs')
  @Get('jobs/:id/charges')
  async getJobCharges(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.getJobCharges(req.authContext!, id);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Put('jobs/:id/charges')
  async updateJobCharges(@Param('id') id: string, @Body() dto: UpdateJobChargesDto, @Req() req: RequestWithAuth) {
    return this.freightService.updateJobCharges(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Post('jobs/:id/calculate-forex')
  async calculateJobForex(@Param('id') id: string, @Body('actualRoe') actualRoe: number, @Req() req: RequestWithAuth) {
    return this.freightService.calculateJobForexGainLoss(req.authContext!, id, Number(actualRoe));
  }

  // --------------------------------------------------------------------------
  // Consolidation & LCL Sub-Jobs
  // --------------------------------------------------------------------------
  @RequirePermissions('maritimeJobs')
  @Get('jobs/:id/sub-jobs')
  async listConsolidationSubJobs(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.listConsolidationSubJobs(req.authContext!, id);
  }

  @RequirePermissions('maritimeJobs')
  @Post('jobs/:id/sub-jobs')
  async createConsolidationSubJob(
    @Param('id') id: string,
    @Body() dto: CreateConsolidationSubJobDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.createConsolidationSubJob(req.authContext!, id, dto);
  }

  // --------------------------------------------------------------------------
  // Digital Shipment e-Folder / Document Binder
  // --------------------------------------------------------------------------
  @RequirePermissions('maritimeJobs')
  @Get('jobs/:id/documents')
  async listJobDocuments(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.freightService.listJobDocuments(req.authContext!, id);
  }

  @RequirePermissions('maritimeJobs')
  @Post('jobs/:id/documents')
  async createJobDocument(@Param('id') id: string, @Body() dto: CreateJobDocumentDto, @Req() req: RequestWithAuth) {
    const uploadedBy = req.authContext?.username || `User #${req.authContext?.userId}`;
    return this.freightService.createJobDocument(req.authContext!, id, dto, uploadedBy);
  }

  @RequirePermissions('maritimeJobs', 'canDelete')
  @Delete('jobs/:id/documents/:docId')
  async deleteJobDocument(@Param('id') id: string, @Param('docId') docId: string, @Req() req: RequestWithAuth) {
    return this.freightService.deleteJobDocument(req.authContext!, id, docId);
  }

  // --------------------------------------------------------------------------
  // Overseas Agent Settlements & Profit Sharing (SOA)
  // --------------------------------------------------------------------------
  @RequirePermissions('maritimeJobs', 'accounting')
  @Get('agent-settlements')
  async listAgentSettlements(
    @Query('agentId') agentId: string,
    @Query('status') status: string,
    @Query('search') search: string,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.listAgentSettlements(req.authContext!, { agentId, status, search });
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Post('agent-settlements')
  @UseInterceptors(IdempotencyInterceptor)
  async createAgentSettlement(@Body() dto: CreateAgentSettlementDto, @Req() req: RequestWithAuth) {
    return this.freightService.createAgentSettlement(req.authContext!, dto);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Patch('agent-settlements/:id/status')
  async updateAgentSettlementStatus(
    @Param('id') id: string,
    @Body() dto: UpdateAgentSettlementStatusDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.updateAgentSettlementStatus(req.authContext!, id, dto);
  }

  @RequirePermissions('maritimeJobs', 'accounting')
  @Get('agent-settlements/agents/:agentId/soa')
  async getAgentStatementOfAccount(@Param('agentId') agentId: string, @Req() req: RequestWithAuth) {
    return this.freightService.getAgentStatementOfAccount(req.authContext!, agentId);
  }

  // --------------------------------------------------------------------------
  // Inland Trucking Trips & Container Dispatch
  // --------------------------------------------------------------------------
  @RequirePermissions('maritimeJobs')
  @Get('inland-trucking-trips')
  async listInlandTruckingTrips(@Query('jobId') jobId: string, @Req() req: RequestWithAuth) {
    return this.freightService.listInlandTruckingTrips(req.authContext!, jobId);
  }

  @RequirePermissions('maritimeJobs')
  @Post('inland-trucking-trips')
  async createInlandTruckingTrip(@Body() dto: CreateInlandTruckingTripDto, @Req() req: RequestWithAuth) {
    return this.freightService.createInlandTruckingTrip(req.authContext!, dto);
  }

  @RequirePermissions('maritimeJobs')
  @Patch('inland-trucking-trips/:id/status')
  async updateInlandTruckingTripStatus(
    @Param('id') id: string,
    @Body() dto: UpdateInlandTruckingTripStatusDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.freightService.updateInlandTruckingTripStatus(req.authContext!, id, dto);
  }

  // --------------------------------------------------------------------------
  // Carrier Live Tracking Hub & API Events
  // --------------------------------------------------------------------------
  @RequireAnyPermission('maritimeContainers', 'maritimeJobs')
  @Post('carrier-tracking/sync')
  async syncCarrierTracking(@Body() dto: CarrierTrackingSyncDto, @Req() req: RequestWithAuth) {
    return this.freightService.syncCarrierTracking(req.authContext!, dto.carrierCode, dto.trackingNumber);
  }

  @RequireAnyPermission('maritimeContainers', 'maritimeJobs')
  @Post('carrier-tracking/events')
  async recordCarrierApiEvent(@Body() dto: CarrierTrackingEventDto, @Req() req: RequestWithAuth) {
    return this.freightService.recordCarrierApiEvent(req.authContext!, dto);
  }

  @RequireAnyPermission('maritimeContainers', 'maritimeJobs')
  @Get('carrier-tracking/:trackingNumber/events')
  async listCarrierApiEvents(@Param('trackingNumber') trackingNumber: string, @Req() req: RequestWithAuth) {
    return this.freightService.listCarrierApiEvents(req.authContext!, trackingNumber);
  }
}
