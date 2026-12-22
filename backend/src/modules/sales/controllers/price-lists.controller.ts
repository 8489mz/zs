import { Controller, Get, Post, Put, Delete, Param, Body, UseGuards, ParseIntPipe, Req } from '@nestjs/common';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequireAnyPermission } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { PriceListsService, UpsertPriceListDto, UpdatePriceListDto } from '../services/price-lists.service';
import { CalculatePriceDto } from '../dto/price-calculate.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';

@Controller(['api/sales/price-lists', 'api/v1/sales/price-lists'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('pricing')
export class PriceListsController {
  constructor(private readonly priceListsService: PriceListsService) {}

  @Get()
  @RequireAnyPermission('sales', 'products', 'pricingCenterView', 'pricingCenterManage', 'canEditPrice')
  async list(@Req() req: RequestWithAuth) {
    const data = await this.priceListsService.listPriceLists(req.authContext!);
    return { data };
  }

  @Get(':id')
  @RequireAnyPermission('sales', 'products', 'pricingCenterView', 'pricingCenterManage', 'canEditPrice')
  async getOne(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    const data = await this.priceListsService.getPriceList(req.authContext!, id);
    return { data };
  }

  @Post()
  @RequireAnyPermission('pricingCenterManage', 'canEditPrice', 'canManageSettings')
  async create(@Req() req: RequestWithAuth, @Body() dto: UpsertPriceListDto) {
    const data = await this.priceListsService.createPriceList(req.authContext!, dto);
    return { data, message: 'تم إنشاء قائمة الأسعار بنجاح' };
  }

  @Put(':id')
  @RequireAnyPermission('pricingCenterManage', 'canEditPrice', 'canManageSettings')
  async update(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number, @Body() dto: UpdatePriceListDto) {
    const data = await this.priceListsService.updatePriceList(req.authContext!, id, dto);
    return { data, message: 'تم تحديث قائمة الأسعار بنجاح' };
  }

  @Delete(':id')
  @RequireAnyPermission('pricingCenterManage', 'canEditPrice', 'canManageSettings')
  async delete(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    await this.priceListsService.deletePriceList(req.authContext!, id);
    return { message: 'تم حذف قائمة الأسعار بنجاح' };
  }

  @Post('calculate')
  @RequireAnyPermission('sales', 'products', 'pricingCenterView', 'pricingCenterManage', 'canEditPrice')
  async calculatePrice(
    @Req() req: RequestWithAuth,
    @Body()
    body: CalculatePriceDto,
  ) {
    const data = await this.priceListsService.calculateEffectivePrice(
      req.authContext!,
      body.customerId || null,
      Number(body.productId),
      Number(body.quantity || 1),
      Number(body.basePrice || 0),
      body.paymentTerms ? { paymentTerms: body.paymentTerms } : undefined,
    );
    return { data };
  }
}
