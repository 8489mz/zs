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
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequireAnyPermission } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { CustomerInstallmentsService } from '../services/customer-installments.service';
import { IdempotencyInterceptor } from '../../../core/idempotency/idempotency.interceptor';
import { RequireIdempotencyKey } from '../../../core/idempotency/require-idempotency-key.decorator';
import { CreateInstallmentPlanDto, PayInstallmentDto, ListInstallmentsQueryDto } from '../dto/customer-installment.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';

@Controller(['api/installments', 'api/v1/installments'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireAnyPermission('sales', 'customers')
@RequireFeature('installments')
export class CustomerInstallmentsController {
  constructor(private readonly installmentsService: CustomerInstallmentsService) {}

  @Get('metrics')
  getMetrics(@Req() req: RequestWithAuth) {
    return this.installmentsService.getSummaryMetrics(req.authContext!);
  }

  @Get('plans')
  listPlans(@Query() query: { customerId?: number; status?: string; search?: string }, @Req() req: RequestWithAuth) {
    return this.installmentsService.listPlans(query, req.authContext!);
  }

  @Get('plans/:id')
  getPlanDetails(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.installmentsService.getPlanDetails(id, req.authContext!);
  }

  // Axis3: the only frontend caller (InstallmentsPage) sends a
  // stable action-scoped key for both plan creation and installment
  // payment; no mobile/Electron caller exists in-repo. A missing key
  // fails closed instead of executing a partial payment unprotected
  // (double-click = two receipts + two journals was C3-01).
  @Post('plans')
  @UseInterceptors(IdempotencyInterceptor)
  @RequireIdempotencyKey()
  createPlan(@Body() dto: CreateInstallmentPlanDto, @Req() req: RequestWithAuth) {
    return this.installmentsService.createPlan(dto, req.authContext!);
  }

  @Get('schedule')
  listInstallments(@Query() query: ListInstallmentsQueryDto, @Req() req: RequestWithAuth) {
    return this.installmentsService.listInstallments(query, req.authContext!);
  }

  @Post(':id/pay')
  @UseInterceptors(IdempotencyInterceptor)
  @RequireIdempotencyKey()
  payInstallment(@Param('id', ParseIntPipe) id: number, @Body() dto: PayInstallmentDto, @Req() req: RequestWithAuth) {
    return this.installmentsService.payInstallment(id, dto, req.authContext!);
  }
}
