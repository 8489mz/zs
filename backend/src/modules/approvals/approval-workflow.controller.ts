import { Controller, Get, Post, Put, Delete, Body, Param, Query, Req, UseGuards } from '@nestjs/common';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import { AllowAuthenticated } from '../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { ApprovalWorkflowService, CreateApprovalRuleDto, ApprovalRequestFilter } from './approval-workflow.service';
import { ApproveApprovalRequestDto, RejectApprovalRequestDto, UpdateApprovalRuleDto } from './dto/approval-write.dto';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';
import { FeatureGuard } from '../../core/auth/guards/feature.guard';

@Controller(['api/approvals', 'api/v1/approvals'])
// Any authenticated user may reach the workflow; ApprovalWorkflowService
// enforces rule-management (admin) and approver role/user per request, so
// no single permission key can gate this without locking out approvers.
@UseGuards(SessionAuthGuard, PermissionsGuard, FeatureGuard)
@RequireFeature('approvals')
export class ApprovalWorkflowController {
  constructor(private readonly approvalService: ApprovalWorkflowService) {}

  @Get('rules')
  @AllowAuthenticated()
  getRules(@Req() req: RequestWithAuth) {
    return this.approvalService.getRules(req.authContext!);
  }

  @Post('rules')
  @AllowAuthenticated()
  createRule(@Body() dto: CreateApprovalRuleDto, @Req() req: RequestWithAuth) {
    return this.approvalService.createRule(dto, req.authContext!);
  }

  @Put('rules/:id')
  @AllowAuthenticated()
  updateRule(@Param('id') id: string, @Body() dto: UpdateApprovalRuleDto, @Req() req: RequestWithAuth) {
    return this.approvalService.updateRule(id, dto, req.authContext!);
  }

  @Delete('rules/:id')
  @AllowAuthenticated()
  deleteRule(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.approvalService.deleteRule(id, req.authContext!);
  }

  @Get('requests')
  @AllowAuthenticated()
  getRequests(@Query() query: ApprovalRequestFilter, @Req() req: RequestWithAuth) {
    return this.approvalService.getRequests(query, req.authContext!);
  }

  @Get('requests/pending-count')
  @AllowAuthenticated()
  getPendingCount(@Req() req: RequestWithAuth) {
    return this.approvalService.getPendingCount(req.authContext!);
  }

  @Get('requests/:id')
  @AllowAuthenticated()
  getRequestDetails(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.approvalService.getRequestDetails(id, req.authContext!);
  }

  @Post('requests/:id/approve')
  @AllowAuthenticated()
  approveRequest(@Param('id') id: string, @Body() body: ApproveApprovalRequestDto, @Req() req: RequestWithAuth) {
    return this.approvalService.approveRequest(id, body?.notes || '', req.authContext!);
  }

  @Post('requests/:id/reject')
  @AllowAuthenticated()
  rejectRequest(@Param('id') id: string, @Body() body: RejectApprovalRequestDto, @Req() req: RequestWithAuth) {
    return this.approvalService.rejectRequest(id, body?.reason || '', req.authContext!);
  }
}
