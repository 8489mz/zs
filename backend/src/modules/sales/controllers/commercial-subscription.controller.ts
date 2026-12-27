import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { IdempotencyInterceptor } from '../../../core/idempotency/idempotency.interceptor';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequirePermissions } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { CommercialSubscriptionService } from '../services/commercial-subscription.service';
import {
  CreateCommercialSubscriptionDto,
  GenerateDueSubscriptionsDto,
  UpdateSubscriptionStatusDto,
} from '../dto/commercial-subscription.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';
import { FeatureGuard } from '../../../core/auth/guards/feature.guard';

@Controller(['api/sales/subscriptions', 'api/v1/sales/subscriptions'])
@UseGuards(SessionAuthGuard, PermissionsGuard, FeatureGuard)
@RequirePermissions('sales')
@RequireFeature('sales')
@UseInterceptors(IdempotencyInterceptor)
export class CommercialSubscriptionController {
  constructor(private readonly subscriptionService: CommercialSubscriptionService) {}

  @Get()
  getSubscriptions(@Query() query: { status?: string; search?: string }, @Req() req: RequestWithAuth) {
    return this.subscriptionService.getSubscriptions(req.authContext!, query);
  }

  @Get(':id')
  getSubscriptionDetails(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.subscriptionService.getSubscriptionDetails(req.authContext!, id);
  }

  @Post()
  createSubscription(@Body() dto: CreateCommercialSubscriptionDto, @Req() req: RequestWithAuth) {
    return this.subscriptionService.createSubscription(req.authContext!, dto);
  }

  @Patch(':id/status')
  updateStatus(@Param('id') id: string, @Body() dto: UpdateSubscriptionStatusDto, @Req() req: RequestWithAuth) {
    return this.subscriptionService.updateStatus(req.authContext!, id, dto);
  }

  @Post('generate-due')
  generateDueInvoices(@Body() dto: GenerateDueSubscriptionsDto, @Req() req: RequestWithAuth) {
    return this.subscriptionService.generateDueInvoices(req.authContext!, dto?.managerPin);
  }
}
