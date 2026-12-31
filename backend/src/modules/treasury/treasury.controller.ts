import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { RequirePermissions } from '../../core/auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { CancelExpenseDto } from './dto/cancel-expense.dto';
import { CreateTreasuryTransferDto } from './dto/create-treasury-transfer.dto';
import { CreateOwnerDrawingDto } from './dto/create-owner-drawing.dto';
import { CreateTreasuryReconciliationDto } from './dto/create-treasury-reconciliation.dto';
import { TreasuryService } from './treasury.service';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';

/*
 * Axis3 treasury/bank transfers + expense vouchers: deliberately
 * NOT @RequireIdempotencyKey-gated. These routes already fail
 * closed on a mandatory client requestKey in the body (service
 * rejects a missing/short key before any write and dedupes on the
 * unique (tenant, request_key) row, returning the prior transfer /
 * expense on retry; the frontend holds one stable attempt key per
 * submission, renewed only when the data changes). Stacking the
 * header interceptor on top would create a second reservation
 * point: a finalize failure would answer recovery_required for a
 * transfer that actually committed, the frontend would release its
 * attempt key, and the next submit under a fresh requestKey could
 * post the transfer twice. One reservation point, already
 * fail-closed — pinned by idempotency-axis3-round2.spec.
 * Expense cancel needs no key either: the locked cancelled marker
 * makes a second cancel return alreadyCancelled without reposting.
 */
@Controller('api')
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('treasury')
export class TreasuryController {
  constructor(private readonly treasuryService: TreasuryService) {}

  @Get(['expenses', 'v1/expenses'])
  @RequirePermissions('treasury')
  listExpenses(@Query() query: Record<string, unknown>, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.treasuryService.listExpenses(query, req.authContext!);
  }

  @Post(['expenses', 'v1/expenses'])
  @RequirePermissions('treasury')
  createExpense(@Body() payload: CreateExpenseDto, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.treasuryService.createExpense(payload, req.authContext!);
  }

  @Post(['expenses/:id/cancel', 'v1/expenses/:id/cancel'])
  @RequirePermissions('treasury')
  cancelExpense(
    @Param('id') id: string,
    @Body() payload: CancelExpenseDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.treasuryService.cancelExpense(Number(id), payload || {}, req.authContext!);
  }

  @Post(['treasury/transfers', 'v1/treasury/transfers'])
  @RequirePermissions('treasury')
  createTransfer(
    @Body() payload: CreateTreasuryTransferDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.treasuryService.createTransfer(payload, req.authContext!);
  }

  @Get(['treasury/owner-drawings', 'v1/treasury/owner-drawings'])
  @RequirePermissions('treasury')
  listOwnerDrawings(
    @Query() query: Record<string, unknown>,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.treasuryService.listOwnerDrawings(query, req.authContext!);
  }

  @Post(['treasury/owner-drawings', 'v1/treasury/owner-drawings'])
  @RequirePermissions('treasury')
  createOwnerDrawing(
    @Body() payload: CreateOwnerDrawingDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.treasuryService.createOwnerDrawing(payload, req.authContext!);
  }

  @Get(['treasury/reconciliation', 'v1/treasury/reconciliation'])
  @RequirePermissions('treasury')
  getReconciliationOverview(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.treasuryService.getReconciliationOverview(req.authContext!);
  }

  @Post(['treasury/reconciliation', 'v1/treasury/reconciliation'])
  @RequirePermissions('treasury')
  createReconciliation(
    @Body() payload: CreateTreasuryReconciliationDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.treasuryService.createReconciliation(payload, req.authContext!);
  }
}
