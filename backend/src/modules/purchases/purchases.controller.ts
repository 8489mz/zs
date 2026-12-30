import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { extname, join } from 'path';
import * as fs from 'fs';
import {
  ATTACHMENT_KIND_EXTENSION,
  ATTACHMENT_KIND_MIME,
  boundedFileInterceptor,
  discardUploadedFile,
  PURCHASE_ATTACHMENT_EXTENSIONS,
  PURCHASE_ATTACHMENT_MAX_BYTES,
  sniffAttachmentKind,
} from '../../core/uploads/bounded-upload';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import { RequireAnyPermission, RequirePermissions } from '../../core/auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { IdempotencyInterceptor } from '../../core/idempotency/idempotency.interceptor';
import {
  RequireIdempotencyKey,
  assertIdempotencyKeyPresent,
} from '../../core/idempotency/require-idempotency-key.decorator';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import {
  ApplySupplierAdvanceDto,
  CreateCustomerPaymentDto,
  CreateSupplierPaymentDto,
} from './dto/create-party-payment.dto';
import {
  CreateSupplierPaymentScheduleDto,
  PaySupplierScheduleInstallmentDto,
} from './dto/supplier-payment-schedule.dto';
import { CreateSupplierBillDto } from './dto/supplier-bill.dto';
import { SupplierBillsService } from './services/supplier-bills.service';
import { UpsertPurchaseDto } from './dto/upsert-purchase.dto';
import { PurchasesService } from './purchases.service';
import { SupplierPaymentSchedulesService } from './services/supplier-payment-schedules.service';
import { MarginProtectionService, ApplyRepricingPayloadDto } from './services/margin-protection.service';
import { GenerateDraftOrdersDto } from './services/purchases-reorder.service';
import { CancelPurchaseDto } from './dto/cancel-purchase.dto';
import { AmendPurchaseDto } from './dto/amend-purchase.dto';
import { ReceivePurchaseGoodsDto } from './dto/receive-purchase-goods.dto';
import { PurchaseLandedCostsService } from './services/purchase-landed-costs.service';
import { ApplyPurchaseLandedCostsDto } from './dto/purchase-landed-cost.dto';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';
import {
  resolveTenantPurchaseFile,
  tenantPurchasesDir,
  uploadsRootDir,
} from '../../core/uploads/tenant-purchase-files';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';

@Controller('api')
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('purchases')
export class PurchasesController {
  constructor(
    private readonly purchasesService: PurchasesService,
    private readonly scheduleService: SupplierPaymentSchedulesService,
    @Optional() private readonly supplierBillsService?: SupplierBillsService,
    @Optional() private readonly landedCostsService?: PurchaseLandedCostsService,
    @Optional() private readonly marginProtectionService?: MarginProtectionService,
  ) {}

  @Get(['purchases', 'v1/purchases'])
  @RequirePermissions('purchases')
  listPurchases(
    @Query() query: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.listPurchases(query, req.authContext!);
  }

  @Get(['purchases/reorder/suggestions', 'v1/purchases/reorder/suggestions'])
  @RequirePermissions('purchases')
  getReorderSuggestions(
    @Query() query: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.getReorderSuggestions(query, req.authContext!);
  }

  @Post(['purchases/reorder/generate-drafts', 'v1/purchases/reorder/generate-drafts'])
  @RequirePermissions('purchases')
  @UseInterceptors(IdempotencyInterceptor)
  generateDraftPurchaseOrders(
    @Body() payload: GenerateDraftOrdersDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.generateDraftPurchaseOrders(payload, req.authContext!);
  }

  @Get(['purchases/check-duplicate', 'v1/purchases/check-duplicate'])
  @RequirePermissions('purchases')
  checkDuplicateBill(
    @Query() query: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.checkDuplicateBill(
      {
        supplierId: Number(query.supplierId || 0),
        supplierInvoiceNo: typeof query.supplierInvoiceNo === 'string' ? query.supplierInvoiceNo : undefined,
        total: query.total !== undefined ? Number(query.total) : undefined,
        date: typeof query.date === 'string' ? query.date : undefined,
        excludePurchaseId: query.excludePurchaseId ? Number(query.excludePurchaseId) : undefined,
      },
      req.authContext!,
    );
  }

  @Get(['purchases/:id', 'v1/purchases/:id'])
  @RequirePermissions('purchases')
  getPurchase(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.purchasesService.getPurchaseById(id, req.authContext!);
  }

  // Axis D: both live frontend paths send a stable ref-held key
  // (PurchaseComposer, new-purchase-order submit), so a missing key
  // fails closed. Service-keyed route: no interceptor here (single
  // reservation point in the service), the assert enforces instead.
  @Post(['purchases', 'v1/purchases'])
  @RequirePermissions('purchases')
  @RequireIdempotencyKey()
  createPurchase(
    @Body() payload: UpsertPurchaseDto,
    @Req() req: RequestWithAuth,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.createPurchase(payload, req.authContext!, assertIdempotencyKeyPresent(idempotencyKey));
  }

  @Put(['purchases/:id', 'v1/purchases/:id'])
  @RequirePermissions('canEditInvoices')
  @UseInterceptors(IdempotencyInterceptor)
  updatePurchase(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpsertPurchaseDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.updatePurchase(id, payload, req.authContext!);
  }

  @Post(['purchases/:id/cancel', 'v1/purchases/:id/cancel'])
  @RequirePermissions('canEditInvoices')
  @UseInterceptors(IdempotencyInterceptor)
  cancelPurchase(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: CancelPurchaseDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.cancelPurchase(
      id,
      String(body?.reason || ''),
      req.authContext!,
      String(body?.managerPin || ''),
    );
  }

  // INV-PURCHASE-CANCEL-AMEND: correcting a posted purchase is cancel +
  // reissue in one transaction. Service-keyed like createPurchase (the
  // single reservation point is the amend service), so the assert
  // enforces the key and there is deliberately no interceptor.
  @Post(['purchases/:id/amend', 'v1/purchases/:id/amend'])
  @RequirePermissions('canEditInvoices')
  @RequireIdempotencyKey()
  amendPurchase(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: AmendPurchaseDto,
    @Req() req: RequestWithAuth,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.amendPurchase(id, body, req.authContext!, assertIdempotencyKeyPresent(idempotencyKey));
  }

  @Get(['purchases/:id/amend-eligibility', 'v1/purchases/:id/amend-eligibility'])
  @RequirePermissions('purchases')
  getPurchaseAmendEligibility(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.getPurchaseAmendEligibility(id, req.authContext!);
  }

  @Post(['purchases/:id/receive-goods', 'v1/purchases/:id/receive-goods'])
  @RequirePermissions('purchases')
  @UseInterceptors(IdempotencyInterceptor)
  receivePurchaseGoods(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: ReceivePurchaseGoodsDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.receivePurchaseGoods(
      id,
      body?.receivedItems || [],
      req.authContext!,
      body?.cashSource,
      {
        supplierInvoiceNo: body?.supplierInvoiceNo,
        confirmedNoSupplierInvoiceNo: body?.confirmedNoSupplierInvoiceNo,
      },
    );
  }

  @Get(['purchases/:id/payment-schedule', 'v1/purchases/:id/payment-schedule'])
  @RequirePermissions('purchases')
  listPurchasePaymentSchedule(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.scheduleService.listForPurchase(id, req.authContext!);
  }

  @Post(['purchases/:id/payment-schedule', 'v1/purchases/:id/payment-schedule'])
  @RequirePermissions('accounts')
  @UseInterceptors(IdempotencyInterceptor)
  createPurchasePaymentSchedule(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: CreateSupplierPaymentScheduleDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.scheduleService.createForPurchase(id, payload, req.authContext!);
  }

  @Get(['suppliers/:id/payment-schedule', 'v1/suppliers/:id/payment-schedule'])
  @RequirePermissions('accounts')
  listSupplierPaymentSchedule(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.scheduleService.listForSupplier(id, req.authContext!);
  }

  @Post(['suppliers/:id/payment-schedule', 'v1/suppliers/:id/payment-schedule'])
  @RequirePermissions('accounts')
  @UseInterceptors(IdempotencyInterceptor)
  createSupplierPaymentSchedule(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: CreateSupplierPaymentScheduleDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.scheduleService.createForSupplier(id, payload, req.authContext!);
  }

  // Axis3: both frontend settle paths now persist a stable key
  // before sending (postIdempotentSupplierInstallment); service-keyed
  // route, so the assert enforces and there is deliberately no
  // interceptor (single reservation point in the schedule service).
  @Post(['supplier-payment-schedules/:id/settle', 'v1/supplier-payment-schedules/:id/settle'])
  @RequirePermissions('accounts')
  @RequireIdempotencyKey()
  settleSupplierSchedule(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: PaySupplierScheduleInstallmentDto,
    @Req() req: RequestWithAuth,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.scheduleService.payInstallment(
      id,
      payload,
      req.authContext!,
      assertIdempotencyKeyPresent(idempotencyKey),
    );
  }

  @Get(['purchases/:id/margin-analysis', 'v1/purchases/:id/margin-analysis'])
  @RequirePermissions('purchases')
  analyzePurchaseMargins(
    @Param('id', ParseIntPipe) id: number,
    @Query('targetMargin') targetMargin: string,
    @Req() req: RequestWithAuth,
  ) {
    if (!this.marginProtectionService) {
      throw new BadRequestException('Margin protection service unavailable');
    }
    const margin = Number(targetMargin) || 25;
    return this.marginProtectionService.analyzePurchaseMargins(id, margin, req.authContext!);
  }

  @Post(['purchases/:id/apply-repricing', 'v1/purchases/:id/apply-repricing'])
  @RequireAnyPermission('pricingCenterManage', 'canManageSettings')
  @UseInterceptors(IdempotencyInterceptor)
  applyPurchaseRepricing(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: ApplyRepricingPayloadDto,
    @Req() req: RequestWithAuth,
  ) {
    if (!this.marginProtectionService) {
      throw new BadRequestException('Margin protection service unavailable');
    }
    return this.marginProtectionService.applyRepricing(id, payload, req.authContext!);
  }

  @Get(['supplier-payments', 'v1/supplier-payments'])
  @RequirePermissions('accounts')
  listSupplierPayments(
    @Query() query: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.listSupplierPayments(req.authContext!, query);
  }

  @Get(['supplier-payments/:id', 'v1/supplier-payments/:id'])
  @RequirePermissions('accounts')
  getSupplierPayment(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.getSupplierPaymentById(id, req.authContext!);
  }

  // Axis D: every frontend caller goes through
  // postIdempotentAccountPayment, which persists a stable key before
  // sending, so a missing key fails closed (service-keyed, assert
  // enforces — see createPurchase).
  @Post(['supplier-payments', 'v1/supplier-payments'])
  @RequirePermissions('accounts')
  @RequireIdempotencyKey()
  createSupplierPayment(
    @Body() payload: CreateSupplierPaymentDto,
    @Req() req: RequestWithAuth,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.createSupplierPayment(
      payload,
      req.authContext!,
      assertIdempotencyKeyPresent(idempotencyKey),
    );
  }

  /* INV-SUPPLIER-ADVANCE-ASSET-ACCOUNT: apply a supplier advance
   * (created with isAdvance) against a later bill — Dr 2110 /
   * Cr 1185, payable and outstanding advance both reduced. No cash
   * moves at apply time. The SupplierAdvancesCard apply form is
   * the UI caller. */
  // Axis3: the only caller (SupplierAdvancesCard) sends a stable
  // action-scoped key; a missing key fails closed so an advance
  // cannot be applied twice by a double-click/retry.
  @Post(['supplier-payments/:id/apply-advance', 'v1/supplier-payments/:id/apply-advance'])
  @RequirePermissions('accounts')
  @UseInterceptors(IdempotencyInterceptor)
  @RequireIdempotencyKey()
  applySupplierAdvance(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: ApplySupplierAdvanceDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.applySupplierAdvance(id, payload, req.authContext!);
  }

  /* INV-SUPPLIER-NONSTOCK-BILL: a bill for things that never touch stock
   * (program, paper, cables, service) — creates the payable the payment
   * and scheduling flows settle. No stock movement of any kind. */
  @Get(['supplier-bills', 'v1/supplier-bills'])
  @RequirePermissions('purchases')
  listSupplierBills(
    @Query() query: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    if (!this.supplierBillsService) {
      throw new BadRequestException('Supplier bills service unavailable');
    }
    return this.supplierBillsService.listSupplierBills(Number(query.supplierId || 0), req.authContext!, {
      page: query.page,
      pageSize: query.pageSize,
    });
  }

  @Post(['supplier-bills', 'v1/supplier-bills'])
  @RequirePermissions('purchases')
  @RequireIdempotencyKey()
  createSupplierBill(
    @Body() payload: CreateSupplierBillDto,
    @Req() req: RequestWithAuth,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    if (!this.supplierBillsService) {
      throw new BadRequestException('Supplier bills service unavailable');
    }
    return this.supplierBillsService.createSupplierBill(
      payload,
      req.authContext!,
      assertIdempotencyKeyPresent(idempotencyKey),
    );
  }

  /* INV-STATEMENT-CUSTOMER-PAYMENT-DETAILS: statement receipt read;
   * :id is the payment id or its COL/REC document number. */
  @Get(['customer-payments/:id', 'v1/customer-payments/:id'])
  @RequirePermissions('accounts')
  getCustomerPayment(@Param('id') id: string, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.purchasesService.getCustomerPaymentById(id, req.authContext!);
  }

  @Post(['customer-payments', 'v1/customer-payments'])
  @RequirePermissions('accounts')
  @RequireIdempotencyKey()
  createCustomerPayment(
    @Body() payload: CreateCustomerPaymentDto,
    @Req() req: RequestWithAuth,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.purchasesService.createCustomerPayment(
      payload,
      req.authContext!,
      assertIdempotencyKeyPresent(idempotencyKey),
    );
  }

  @Post(['purchases/attachments/upload', 'v1/purchases/attachments/upload'])
  @RequirePermissions('purchases')
  @UseInterceptors(
    boundedFileInterceptor('file', {
      maxBytes: PURCHASE_ATTACHMENT_MAX_BYTES,
      extensions: PURCHASE_ATTACHMENT_EXTENSIONS,
      storage: 'disk',
      // SA3 closure: the caller's tenant folder only, under the one
      // uploads root (Z_DATA_DIR on desktop, cwd otherwise).
      destination: (req: unknown) =>
        tenantPurchasesDir(requireTenantScope((req as RequestWithAuth).authContext!).tenantId),
      destinationRoot: uploadsRootDir(),
      // Server-generated random name; extension is re-derived from the
      // sniffed content kind in the handler, never trusted from client.
      filename: () => randomUUID(),
    }),
  )
  async uploadAttachment(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file uploaded');
    try {
      // Reject double extensions explicitly (e.g. invoice.pdf.html).
      if (file.originalname.split('.').length > 2) {
        throw new BadRequestException('الملفات ذات الامتدادات المتعددة غير مسموحة');
      }
      // Magic-byte check: declared mimetype/extension are client input.
      // An HTML payload renamed .png must never be stored (and later
      // served) as an image.
      const handle = await fs.promises.open(file.path, 'r');
      const head = Buffer.alloc(16);
      try {
        await handle.read(head, 0, 16, 0);
      } finally {
        await handle.close();
      }
      const kind = sniffAttachmentKind(head);
      if (!kind) {
        throw new BadRequestException('نوع الملف غير مسموح به');
      }
      const declaredExt = extname(file.originalname).toLowerCase();
      const kindExt = ATTACHMENT_KIND_EXTENSION[kind];
      if (declaredExt !== kindExt && !(kind === 'jpeg' && declaredExt === '.jpeg')) {
        throw new BadRequestException('نوع الملف غير مسموح به');
      }
      const finalName = `${file.filename}${kindExt}`;
      await fs.promises.rename(file.path, join(file.destination, finalName));
      return {
        fileName: file.originalname,
        fileUrl: finalName,
        fileSize: file.size,
        fileType: ATTACHMENT_KIND_MIME[kind],
      };
    } catch (err) {
      // A rejected attachment leaves no orphan on disk.
      await discardUploadedFile(file);
      throw err;
    }
  }

  @Get([
    'purchases/:purchaseId/attachments/:attachmentId/download',
    'v1/purchases/:purchaseId/attachments/:attachmentId/download',
  ])
  @RequirePermissions('purchases')
  async downloadPurchaseAttachment(
    @Param('purchaseId', ParseIntPipe) purchaseId: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Req() req: RequestWithAuth,
    @Res() res: Response,
  ) {
    const { attachment } = await this.purchasesService.getPurchaseAttachment(
      purchaseId,
      attachmentId,
      req.authContext!,
    );
    const fileUrl = String((attachment as Record<string, unknown>).file_url || '').trim();
    // SA3 closure: tenant folder first; the legacy shared folder is a
    // read-only fallback for this tenant's own row only. A symlink at
    // any component refuses instead of being followed.
    const resolved = await resolveTenantPurchaseFile(requireTenantScope(req.authContext!).tenantId, fileUrl);
    if (!resolved) {
      throw new BadRequestException('ملف المرفق غير موجود');
    }
    res.sendFile(resolved.filePath);
  }

  @Get(['purchases/:id/landed-costs', 'v1/purchases/:id/landed-costs'])
  @RequirePermissions('purchases')
  getPurchaseLandedCosts(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    if (!this.landedCostsService) throw new BadRequestException('خدمة تكلفة الوصول غير مفعلة');
    return this.landedCostsService.getPurchaseLandedCosts(id, req.authContext!);
  }

  @Post(['purchases/:id/landed-costs', 'v1/purchases/:id/landed-costs'])
  @RequirePermissions('canEditInvoices')
  @UseInterceptors(IdempotencyInterceptor)
  applyPurchaseLandedCosts(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: ApplyPurchaseLandedCostsDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    if (!this.landedCostsService) throw new BadRequestException('خدمة تكلفة الوصول غير مفعلة');
    return this.landedCostsService.applyPurchaseLandedCosts(id, payload, req.authContext!);
  }
}
