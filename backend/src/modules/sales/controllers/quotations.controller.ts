import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { IdempotencyInterceptor } from '../../../core/idempotency/idempotency.interceptor';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequirePermissions } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { QuotationsService } from '../services/quotations.service';
import { CreateQuotationDto, UpdateQuotationDto } from '../dto/quotation.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';
import { FeatureGuard } from '../../../core/auth/guards/feature.guard';

@Controller(['api/quotations', 'api/v1/quotations'])
@UseGuards(SessionAuthGuard, PermissionsGuard, FeatureGuard)
@RequirePermissions('sales')
@RequireFeature('sales')
@UseInterceptors(IdempotencyInterceptor)
export class QuotationsController {
  constructor(private readonly quotationsService: QuotationsService) {}

  @Get()
  listQuotations(@Query() query: { status?: string; search?: string }, @Req() req: RequestWithAuth) {
    return this.quotationsService.listQuotations(req.authContext!, query);
  }

  @Get(':id')
  getQuotationById(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.quotationsService.getQuotationById(id, req.authContext!);
  }

  @Post()
  createQuotation(@Body() dto: CreateQuotationDto, @Req() req: RequestWithAuth) {
    return this.quotationsService.createQuotation(dto, req.authContext!);
  }

  @Put(':id')
  updateQuotation(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateQuotationDto, @Req() req: RequestWithAuth) {
    return this.quotationsService.updateQuotation(id, dto, req.authContext!);
  }

  @Delete(':id')
  deleteQuotation(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.quotationsService.deleteQuotation(id, req.authContext!);
  }

  @Post(':id/convert-to-sale')
  convertToSale(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.quotationsService.convertToSale(id, req.authContext!);
  }
}
