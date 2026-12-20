import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Req,
  UseGuards,
  Headers,
  BadRequestException,
  UseInterceptors,
} from '@nestjs/common';
import { IdempotencyInterceptor } from '../../../core/idempotency/idempotency.interceptor';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequirePermissions, RequireAnyPermission } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { PosTerminalService, TerminalPaymentRequestDto } from '../services/pos-terminal.service';
import { BridgeCallbackDto, BridgePollDto, TestTerminalConnectionDto } from '../dto/pos-terminal.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';

@Controller(['api/sales/pos/terminals', 'api/v1/sales/pos/terminals'])
@RequireFeature('posTerminal')
@UseInterceptors(IdempotencyInterceptor)
export class PosTerminalController {
  constructor(private readonly terminalService: PosTerminalService) {}

  @Post('test-connection')
  @UseGuards(SessionAuthGuard, PermissionsGuard)
  @RequireAnyPermission('sales', 'canManageSettings')
  async testConnection(@Req() req: RequestWithAuth, @Body() body: TestTerminalConnectionDto) {
    const result = await this.terminalService.testConnection(String(req.authContext!.tenantId), body);
    return {
      success: true,
      data: result,
    };
  }

  @Get()
  @UseGuards(SessionAuthGuard, PermissionsGuard)
  @RequirePermissions('sales')
  async getTerminals(@Req() req: RequestWithAuth) {
    const terminals = await this.terminalService.getTerminals(String(req.authContext!.tenantId));
    return {
      success: true,
      data: terminals,
    };
  }

  @Post('charge')
  @UseGuards(SessionAuthGuard, PermissionsGuard)
  @RequirePermissions('sales')
  async initiateCharge(@Req() req: RequestWithAuth, @Body() body: TerminalPaymentRequestDto) {
    const session = await this.terminalService.initiatePayment(String(req.authContext!.tenantId), body);
    return {
      success: true,
      data: session,
    };
  }

  @Get('status/:transactionId')
  @UseGuards(SessionAuthGuard, PermissionsGuard)
  @RequirePermissions('sales')
  async checkStatus(@Param('transactionId') transactionId: string, @Req() req: RequestWithAuth) {
    const session = await this.terminalService.getPaymentStatus(String(req.authContext!.tenantId), transactionId);
    return {
      success: true,
      data: session,
    };
  }

  @Post('cancel/:transactionId')
  @UseGuards(SessionAuthGuard, PermissionsGuard)
  @RequirePermissions('sales')
  async cancelCharge(@Param('transactionId') transactionId: string, @Req() req: RequestWithAuth) {
    const session = await this.terminalService.cancelPayment(String(req.authContext!.tenantId), transactionId);
    return {
      success: true,
      data: session,
    };
  }

  // --- Hardware Bridge Outbound Relay Endpoints ---

  @Post('bridge/poll')
  async pollBridge(@Body() body: BridgePollDto, @Headers('x-zs-bridge-key') bridgeKey?: string) {
    if (!body?.tenantId) throw new BadRequestException('tenantId is required');
    this.terminalService.assertBridgeAuthenticated(String(body.tenantId).trim(), bridgeKey);
    const result = await this.terminalService.pollBridge(String(body.tenantId).trim());
    return {
      success: true,
      data: result,
    };
  }

  @Post('bridge/callback')
  async bridgeCallback(
    @Body()
    body: BridgeCallbackDto,
    @Headers('x-zs-bridge-key') bridgeKey?: string,
  ) {
    if (!body?.jobId || !body?.tenantId) throw new BadRequestException('jobId and tenantId are required');
    this.terminalService.assertBridgeAuthenticated(String(body.tenantId).trim(), bridgeKey);
    const success = await this.terminalService.handleBridgeCallback(String(body.tenantId).trim(), body);
    return {
      success,
    };
  }
}
