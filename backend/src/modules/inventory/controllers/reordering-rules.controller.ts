import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequirePermissions } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { ReorderingRulesService } from '../services/reordering-rules.service';
import {
  CreateReorderingRuleDto,
  UpdateReorderingRuleDto,
  RunReorderingEvaluationDto,
} from '../dto/reordering-rule.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';

@Controller(['api/inventory/reordering-rules', 'api/v1/inventory/reordering-rules'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('inventory')
export class ReorderingRulesController {
  constructor(private readonly reorderingService: ReorderingRulesService) {}

  // Van Package 4 slice B (P1-47): reads need the inventory
  // permission; every write/run needs canAdjustInventory. The
  // scheduler calls the service directly with its system actor and
  // never passes through this controller.
  @Get()
  @RequirePermissions('inventory')
  listRules(
    @Query() query: { warehouseId?: string; status?: 'all' | 'breached' | 'normal'; q?: string },
    @Req() req: RequestWithAuth,
  ) {
    return this.reorderingService.listRules(
      {
        warehouseId: query.warehouseId ? Number(query.warehouseId) : undefined,
        status: query.status,
        q: query.q,
      },
      req.authContext!,
    );
  }

  @Post()
  @RequirePermissions('canAdjustInventory')
  createRule(@Body() dto: CreateReorderingRuleDto, @Req() req: RequestWithAuth) {
    return this.reorderingService.createRule(dto, req.authContext!);
  }

  @Put(':id')
  @RequirePermissions('canAdjustInventory')
  updateRule(@Param('id') id: string, @Body() dto: UpdateReorderingRuleDto, @Req() req: RequestWithAuth) {
    return this.reorderingService.updateRule(Number(id), dto, req.authContext!);
  }

  @Delete(':id')
  @RequirePermissions('canAdjustInventory')
  deleteRule(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.reorderingService.deleteRule(Number(id), req.authContext!);
  }

  @Post('run')
  @RequirePermissions('canAdjustInventory')
  runEvaluation(@Body() dto: RunReorderingEvaluationDto, @Req() req: RequestWithAuth) {
    return this.reorderingService.runEvaluation(dto, req.authContext!);
  }
}
