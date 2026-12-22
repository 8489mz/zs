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
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequirePermissions } from '../../../core/auth/decorators/permissions.decorator';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { IdempotencyInterceptor } from '../../../core/idempotency/idempotency.interceptor';
import { RequireIdempotencyKey } from '../../../core/idempotency/require-idempotency-key.decorator';
import { GoodsReceiptService } from '../services/goods-receipt.service';
import { CreateGoodsReceiptDto, CreateGrnBillDto, VerifyThreeWayMatchDto } from '../dto/goods-receipt.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';

@Controller(['api/goods-receipts', 'api/v1/goods-receipts'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequirePermissions('purchases')
@RequireFeature('purchases')
export class GoodsReceiptController {
  constructor(private readonly goodsReceiptService: GoodsReceiptService) {}

  @Get()
  listReceipts(
    @Query() query: { supplierId?: string; status?: string; search?: string; page?: string; pageSize?: string },
    @Req() req: RequestWithAuth,
  ) {
    return this.goodsReceiptService.listGoodsReceipts(
      {
        supplierId: query.supplierId ? parseInt(query.supplierId, 10) : undefined,
        status: query.status,
        search: query.search,
        page: query.page,
        pageSize: query.pageSize,
      },
      req.authContext!,
    );
  }

  @Get(':id')
  getReceiptById(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.goodsReceiptService.getGoodsReceipt(id, req.authContext!);
  }

  // Axis D: the only frontend caller (GoodsReceiptModal) sends a
  // stable action-scoped key, so a missing key fails closed.
  // POST bills stays unmarked: it has no frontend caller today.
  @Post()
  @UseInterceptors(IdempotencyInterceptor)
  @RequireIdempotencyKey()
  createReceipt(@Body() dto: CreateGoodsReceiptDto, @Req() req: RequestWithAuth) {
    return this.goodsReceiptService.createGoodsReceipt(dto, req.authContext!);
  }

  @Post('bills')
  @UseInterceptors(IdempotencyInterceptor)
  createBillFromReceipts(@Body() dto: CreateGrnBillDto, @Req() req: RequestWithAuth) {
    return this.goodsReceiptService.createBillFromReceipts(dto, req.authContext!);
  }

  @Post(':id/post')
  @UseInterceptors(IdempotencyInterceptor)
  @RequireIdempotencyKey()
  postReceipt(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.goodsReceiptService.postGoodsReceipt(id, req.authContext!);
  }

  @Post('purchases/:purchaseId/verify-three-way-match')
  @UseInterceptors(IdempotencyInterceptor)
  verifyThreeWayMatch(
    @Param('purchaseId', ParseIntPipe) purchaseId: number,
    @Body() dto: VerifyThreeWayMatchDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.goodsReceiptService.verifyPurchaseThreeWayMatch(purchaseId, dto, req.authContext!);
  }
}
