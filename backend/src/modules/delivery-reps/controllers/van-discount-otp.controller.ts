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
import { IdempotencyInterceptor } from '../../../core/idempotency/idempotency.interceptor';
import { RequirePermissions } from '../../../core/auth/decorators/permissions.decorator';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { CreateDiscountApprovalOtpDto } from '../dto/van-discount-otp.dto';
import { VanDiscountApprovalOtpService } from '../services/van-discount-approval-otp.service';

@Controller(['api/van-sales/admin/discount-otps', 'api/v1/van-sales/admin/discount-otps'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@UseInterceptors(IdempotencyInterceptor)
@RequireFeature('deliveryReps')
@RequirePermissions('deliveryRepsAdmin')
export class VanDiscountOtpController {
  constructor(private readonly otpService: VanDiscountApprovalOtpService) {}

  @Get()
  async listOtps(
    @Req() req: RequestWithAuth,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.otpService.listOtps(req.authContext!, {
      limit: limit ? Number(limit) : 30,
      offset: offset ? Number(offset) : 0,
      status:
        status === 'active' || status === 'consumed' || status === 'revoked' || status === 'expired' ? status : 'all',
      search: search?.trim() || undefined,
    });
  }

  @Post()
  async generateOtp(@Req() req: RequestWithAuth, @Body() body: CreateDiscountApprovalOtpDto) {
    return this.otpService.generateOtp(req.authContext!, body);
  }

  @Post(':id/revoke')
  async revokeOtp(@Req() req: RequestWithAuth, @Param('id', ParseIntPipe) id: number) {
    return this.otpService.revokeOtp(req.authContext!, id);
  }
}
