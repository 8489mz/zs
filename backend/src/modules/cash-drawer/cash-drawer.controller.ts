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
import { RequirePermissions, RequireAnyPermission } from '../../core/auth/decorators/permissions.decorator';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { IdempotencyInterceptor } from '../../core/idempotency/idempotency.interceptor';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { CashDrawerService } from './cash-drawer.service';
import { CashDrawerCounterpartService } from './cash-drawer-counterpart.service';
import { CashMovementDto } from './dto/cash-movement.dto';
import { CloseCashierShiftDto } from './dto/close-cashier-shift.dto';
import { OpenCashierShiftDto } from './dto/open-cashier-shift.dto';
import { ReverseCashMovementDto } from './dto/reverse-cash-movement.dto';
import { ReviewCashierShiftDto } from './dto/review-cashier-shift.dto';

@Controller('api')
@UseGuards(SessionAuthGuard, PermissionsGuard)
// P10 (INV-VAN-GENERAL-FEATURE-OVERRIDES): the drawer is a feature-gated
// surface, not permission-only. A super-admin hide override on
// 'cashDrawer' refuses every endpoint on this controller — even for a
// user holding the cashDrawer permission — and a grant opens it on
// wholesale_van where the mode default blocks it.
@RequireFeature('cashDrawer')
export class CashDrawerController {
  constructor(
    private readonly cashDrawerService: CashDrawerService,
    private readonly counterpartService: CashDrawerCounterpartService,
  ) {}

  @Get(['cashier-shifts', 'v1/cashier-shifts'])
  @RequireAnyPermission('cashDrawer', 'hrPayroll', 'hrPayrollManage', 'hr', 'accounting')
  list(@Query() query: Record<string, unknown>, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.cashDrawerService.listCashierShifts(query, req.authContext!);
  }

  @Get(['cashier-shifts/:id/sold-items', 'v1/cashier-shifts/:id/sold-items'])
  @RequireAnyPermission('cashDrawer', 'reports', 'accounting')
  soldItems(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.cashDrawerService.getShiftSoldItems(id, req.authContext!);
  }

  // INV-CASH-DRAWER-COUNTERPART-CASHIER-ACCESS: narrow counterpart
  // list for the drawer movement form. Cashiers hold `cashDrawer`
  // by default; the full chart endpoint stays behind
  // AccountingAccessGuard (super_admin / admin / `accounting` only).
  @Get(['cashier-shifts/counterpart-accounts', 'v1/cashier-shifts/counterpart-accounts'])
  @RequirePermissions('cashDrawer')
  counterpartAccounts(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.counterpartService.listCounterpartAccounts(req.authContext!);
  }

  // INV-OFFLINE-PROVISIONAL-SHIFT-CONFLICT-IDEMPOTENCY: the
  // offline sync opens a provisional shift with
  // x-idempotency-key: shift.id. Without the interceptor the key
  // was ignored server-side, so a retry after a lost response
  // came back as SHIFT_ALREADY_OPEN instead of the shift that was
  // already created. The interceptor replays the original open
  // response for the same key, so a retry is idempotent — the
  // same shift, no duplicate. Unkeyed opens (the online modal
  // and the drawer mutations) send no key and pass through
  // unchanged. A first attempt that failed with a business error
  // records a 'failed' reservation; the offline sync resolves it
  // through the generic status/reset endpoints before retrying
  // (the same pattern as offline sales), so a resolved blocker
  // unblocks the retry instead of replaying the stale failure.
  @Post(['cashier-shifts/open', 'v1/cashier-shifts/open'])
  @RequirePermissions('cashDrawer')
  @UseInterceptors(IdempotencyInterceptor)
  open(@Body() payload: OpenCashierShiftDto, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.cashDrawerService.openCashierShift(payload, req.authContext!);
  }

  @Post(['cashier-shifts/:id/cash-movement', 'v1/cashier-shifts/:id/cash-movement'])
  @RequirePermissions('cashDrawer')
  movement(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: CashMovementDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.cashDrawerService.recordCashMovement(id, payload, req.authContext!);
  }

  @Post([
    'cashier-shifts/:id/cash-movements/:movementId/reverse',
    'v1/cashier-shifts/:id/cash-movements/:movementId/reverse',
  ])
  @RequirePermissions('cashDrawer')
  @UseInterceptors(IdempotencyInterceptor)
  reverseMovement(
    @Param('id', ParseIntPipe) id: number,
    @Param('movementId', ParseIntPipe) movementId: number,
    @Body() payload: ReverseCashMovementDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.cashDrawerService.reverseCashMovement(id, movementId, payload || {}, req.authContext!);
  }

  @Post(['cashier-shifts/:id/close', 'v1/cashier-shifts/:id/close'])
  @RequirePermissions('cashDrawer')
  @UseInterceptors(IdempotencyInterceptor)
  close(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: CloseCashierShiftDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.cashDrawerService.closeCashierShift(id, payload, req.authContext!);
  }

  @Post(['cashier-shifts/:id/review-close', 'v1/cashier-shifts/:id/review-close'])
  @RequirePermissions('cashDrawer')
  @UseInterceptors(IdempotencyInterceptor)
  reviewClose(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: ReviewCashierShiftDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.cashDrawerService.reviewCashierShiftClose(id, payload, req.authContext!);
  }
}
