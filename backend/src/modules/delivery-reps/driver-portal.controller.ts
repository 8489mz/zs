import { Body, Controller, Get, Headers, Optional, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { IdempotencyService } from '../../core/idempotency/idempotency.service';
import { DeliveryRepsService } from './delivery-reps.service';
import { DriverChangePinDto, DriverLoginDto, DriverSettleOrderDto } from './dto/driver-portal.dto';

@Controller(['api/driver-portal', 'api/v1/driver-portal'])
export class DriverPortalController {
  constructor(
    private readonly service: DeliveryRepsService,
    @Optional() private readonly idempotencyService?: IdempotencyService,
  ) {}

  @Post('login')
  login(@Body() body: DriverLoginDto) {
    return this.service.driverLogin(body);
  }

  // INV-DRIVER-PIN-FIRST-LOGIN-CHANGE: the only driver-portal call a
  // rep still on the default PIN must be able to reach; it verifies the
  // current PIN and returns a fresh, unflagged token.
  @Post('change-pin')
  async changePin(@Headers('authorization') authHeader: string, @Body() body: DriverChangePinDto) {
    const driver = await this.service.verifyDriverToken(authHeader);
    return this.service.driverChangePin(driver, body);
  }

  // Also returns the current rep snapshot (same shape as the login
  // rep, including permissions) so the portal can refresh a stale
  // permissions snapshot with its current token — the PIN is never
  // stored on the device and is never replayed for a refresh.
  @Get('profile')
  async getProfile(@Headers('authorization') authHeader: string) {
    const driver = await this.service.verifyDriverToken(authHeader);
    await this.service.assertDriverPinChanged(driver);
    const [rep, token] = await Promise.all([
      this.service.driverProfile(driver),
      this.service.refreshDriverToken(driver),
    ]);
    return { ok: true, driver, rep, token };
  }

  @Get('orders')
  async getOrders(
    @Headers('authorization') authHeader: string,
    @Query('status') status?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const driver = await this.service.verifyDriverToken(authHeader);
    await this.service.assertDriverPinChanged(driver);
    return this.service.driverListOrders(driver.repId, driver.tenantId, driver.accountId, {
      status,
      dateFrom,
      dateTo,
      page: Number(page),
      pageSize: Number(pageSize),
    });
  }

  @Post('orders/:saleId/settle')
  async settleOrder(
    @Param('saleId', ParseIntPipe) saleId: number,
    @Headers('authorization') authHeader: string,
    @Body() body: DriverSettleOrderDto,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ) {
    const driver = await this.service.verifyDriverToken(authHeader);
    await this.service.assertDriverPinChanged(driver);
    const run = () => this.service.driverSettleOrder(saleId, driver.repId, driver.tenantId, body);
    if (idempotencyKey && this.idempotencyService) {
      return this.idempotencyService.executeIdempotent(
        {
          tenantId: driver.tenantId,
          accountId: driver.accountId,
          idempotencyKey,
          operationType: 'POST:/api/driver-portal/orders/:saleId/settle',
          payload: body,
          pathParams: { saleId: String(saleId) },
        },
        run,
      );
    }
    return run();
  }
}
