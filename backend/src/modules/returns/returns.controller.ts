import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { RequirePermissions } from '../../core/auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { IdempotencyInterceptor } from '../../core/idempotency/idempotency.interceptor';
import { RequireIdempotencyKey } from '../../core/idempotency/require-idempotency-key.decorator';
import { CreateReturnDto } from './dto/create-return.dto';
import { ReturnsService } from './returns.service';
import type { ConditionalDiscountForfeitBreakdown } from './engines/conditional-header-discount-return.engine';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';

@Controller('api')
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('returns')
export class ReturnsController {
  constructor(private readonly returnsService: ReturnsService) {}

  @Get(['returns', 'v1/returns'])
  @RequirePermissions('returns')
  listReturns(@Query() query: Record<string, unknown>, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.returnsService.listReturns(query, req.authContext!);
  }

  @Get(['returns/invoices/:type/:invoiceId/quantities', 'v1/returns/invoices/:type/:invoiceId/quantities'])
  @RequirePermissions('returns')
  getInvoiceReturnedQuantities(
    @Param('type') type: string,
    @Param('invoiceId', ParseIntPipe) invoiceId: number,
    @Req() req: RequestWithAuth,
  ): Promise<{ returnedQtyByLine: Record<string, number>; blockedProductIds: string[] }> {
    return this.returnsService.getInvoiceReturnedQuantities(type, invoiceId, req.authContext!);
  }

  /* INV-STATEMENT-RETURN-ROW-DETAILS: single return-document read for the
   * statement details button. Registered after the specific
   * 'returns/invoices/...' route so that path never reaches this handler
   * (ParseIntPipe would also reject the 'invoices' segment). */
  @Get(['returns/:id', 'v1/returns/:id'])
  @RequirePermissions('returns')
  getReturnById(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.returnsService.getReturnById(id, req.authContext!);
  }

  /* INV-REST-RETURN-RELIEF-TRUTH (T10-D): the return dialog reads
   * the refund from the backend preview — the same
   * computeSalesReturnRelief createSaleReturn uses — never a local
   * copy of the ratio. Registered before the POST /api/returns
   * create route; it takes the same body shape as a create. */
  @Post(['returns/preview', 'v1/returns/preview'])
  @RequirePermissions('returns')
  previewReturnRelief(
    @Body() payload: CreateReturnDto,
    @Req() req: RequestWithAuth,
  ): Promise<{
    goodsTotal: number;
    originalGoodsTotal: number;
    tipRelief: number;
    courierRelief: number;
    totalRelief: number;
    refundTotal: number;
    forfeit?: ConditionalDiscountForfeitBreakdown;
  }> {
    return this.returnsService.previewReturnRelief(payload, req.authContext!);
  }

  // Axis D: the only frontend caller (ReturnsWorkspace) sends a
  // stable frozen-attempt key and returnsApi.create always sends a
  // key, so a missing key fails closed.
  @Post(['returns', 'v1/returns'])
  @RequirePermissions('returns')
  @UseInterceptors(IdempotencyInterceptor)
  @RequireIdempotencyKey()
  createReturn(@Body() payload: CreateReturnDto, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.returnsService.createReturn(payload, req.authContext!);
  }

  /* INV-RETURN-LEGACY-RECONCILIATION-SETTLEMENT: admin-only settlement
   * for a poisoned sale invoice — the action the returns workspace
   * offers when the legacy guard blocks a second return, instead of
   * leaving the merchant at a dead end. The service enforces the
   * admin role; this route only requires the returns permission. */
  @Post(['returns/sale/:invoiceId/reconcile-legacy', 'v1/returns/sale/:invoiceId/reconcile-legacy'])
  @RequirePermissions('returns')
  reconcileLegacySaleReturn(
    @Param('invoiceId', ParseIntPipe) invoiceId: number,
    @Req() req: RequestWithAuth,
  ): Promise<{
    invoiceId: number;
    saleLinesBackfilled: number;
    returnItemsReconciled: number;
    unresolvedLegacyProducts: number[];
  }> {
    return this.returnsService.reconcileLegacySaleReturn(invoiceId, req.authContext!);
  }
}
