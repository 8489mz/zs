import {
  Controller,
  ForbiddenException,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Req,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import {
  AllowAuthenticated,
  RequireAnyPermission,
  RequirePermissions,
} from '../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import { AiCopilotService, CopilotResponse } from './ai-copilot.service';
import { AiAgentService, AgentChatResponse } from './services/ai-agent.service';
import { AiKnowledgeService } from './services/ai-knowledge.service';
import {
  AddKnowledgeSourceDto,
  AgentChatDto,
  GetAiModelsDto,
  SaveAiConfigDto,
  TestAiKeyDto,
} from './dto/ai-copilot-write.dto';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';
import { FeatureGuard } from '../../core/auth/guards/feature.guard';

@Controller(['api/ai-copilot', 'api/v1/ai-copilot'])
// PermissionsGuard on every route: chat/ask/sessions are any-authenticated
// (the services scope the data by actor.permissions and own sessions by
// user_id), knowledge mutations require canManageSettings, and AI config /
// key testing require settings management.
@UseGuards(SessionAuthGuard, PermissionsGuard, FeatureGuard)
@RequireFeature('aiCopilot')
export class AiCopilotController {
  constructor(
    private readonly copilotService: AiCopilotService,
    private readonly agentService: AiAgentService,
    private readonly knowledgeService: AiKnowledgeService,
  ) {}

  private assertCanManageAiSettings(req: RequestWithAuth): void {
    const auth = req.authContext;
    if (
      !auth ||
      (auth.role !== 'admin' &&
        auth.role !== 'super_admin' &&
        !auth.permissions?.includes('settings') &&
        !auth.permissions?.includes('canManageSettings'))
    ) {
      throw new ForbiddenException('Missing settings management permission');
    }
  }

  /**
   * New Conversational Reasoning Agent Endpoint (Multi-turn + Tools + Out-of-the-box reasoning)
   */
  @Post('agent/chat')
  @AllowAuthenticated()
  async chatAgent(@Body() body: AgentChatDto, @Req() req: RequestWithAuth): Promise<AgentChatResponse> {
    const actor = req.authContext!;
    const { tenantId } = requireTenantScope(actor);
    const aiConfig = await this.copilotService.getEffectiveAiConfig(tenantId);

    return this.agentService.chat(
      body.message,
      body.sessionId,
      actor,
      aiConfig.apiKey?.trim(),
      aiConfig.provider,
      aiConfig.model,
      aiConfig.baseUrl,
    );
  }

  /**
   * List recent chat sessions
   */
  @Get('agent/sessions')
  @AllowAuthenticated()
  listSessions(@Req() req: RequestWithAuth) {
    return this.agentService.listUserSessions(req.authContext!);
  }

  /**
   * Get messages for a specific session
   */
  @Get('agent/sessions/:id/messages')
  @AllowAuthenticated()
  getSessionMessages(@Param('id') sessionId: string, @Req() req: RequestWithAuth) {
    return this.agentService.getSessionMessages(sessionId, req.authContext!);
  }

  /**
   * Add a new document / policy / manual to the knowledge base (Chatbase style)
   */
  @Post('knowledge/sources')
  @RequirePermissions('canManageSettings')
  async addKnowledgeSource(
    @Body()
    body: AddKnowledgeSourceDto,
    @Req() req: RequestWithAuth,
  ) {
    const actor = req.authContext!;
    const { tenantId } = requireTenantScope(actor);
    const aiConfig = await this.copilotService.getEffectiveAiConfig(tenantId);

    return this.knowledgeService.addSource(body, actor, aiConfig.apiKey?.trim(), aiConfig.provider);
  }

  /**
   * List company knowledge sources
   */
  @Get('knowledge/sources')
  @AllowAuthenticated()
  listKnowledgeSources(@Req() req: RequestWithAuth) {
    return this.knowledgeService.listSources(req.authContext!);
  }

  /**
   * Delete a knowledge source
   */
  @Delete('knowledge/sources/:id')
  @RequirePermissions('canManageSettings')
  deleteKnowledgeSource(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.knowledgeService.deleteSource(id, req.authContext!);
  }

  /**
   * Auto-index active product catalog into knowledge base
   */
  @Post('knowledge/auto-index-products')
  @RequirePermissions('canManageSettings')
  async autoIndexProducts(@Req() req: RequestWithAuth) {
    const actor = req.authContext!;
    const { tenantId } = requireTenantScope(actor);
    const aiConfig = await this.copilotService.getEffectiveAiConfig(tenantId);

    return this.knowledgeService.autoIndexProducts(actor, aiConfig.apiKey?.trim(), aiConfig.provider);
  }

  // --- Legacy Endpoints for Backwards Compatibility ---

  @Post('ask')
  @AllowAuthenticated()
  ask(@Body('question') question: string, @Req() req: RequestWithAuth): Promise<CopilotResponse> {
    return this.copilotService.ask(question, req.authContext!);
  }

  @Get('config')
  @RequireAnyPermission('settings', 'canManageSettings')
  getConfig(@Req() req: RequestWithAuth) {
    this.assertCanManageAiSettings(req);
    return this.copilotService.getConfig(req.authContext!);
  }

  @Post('config')
  @RequireAnyPermission('settings', 'canManageSettings')
  saveConfig(
    @Body()
    body: SaveAiConfigDto,
    @Req() req: RequestWithAuth,
  ) {
    this.assertCanManageAiSettings(req);
    return this.copilotService.saveConfig(body, req.authContext!);
  }

  @Post('test-key')
  @RequireAnyPermission('settings', 'canManageSettings')
  testKey(
    @Body()
    body: TestAiKeyDto,
    @Req() req: RequestWithAuth,
  ) {
    this.assertCanManageAiSettings(req);
    return this.copilotService.testAiKey(body, req.authContext!);
  }

  @Post('models')
  @RequireAnyPermission('settings', 'canManageSettings')
  getModels(
    @Body()
    body: GetAiModelsDto,
    @Req() req: RequestWithAuth,
  ) {
    this.assertCanManageAiSettings(req);
    return this.copilotService.getAvailableModels(body, req.authContext!);
  }

  // Prompt 8 [X17]: bot simulation spends provider tokens, so it is
  // settings management (like the WhatsApp simulate route), never any
  // authenticated user; the service charges the tenant token quota.
  @Post('simulate-bot')
  @RequirePermissions('canManageSettings')
  simulateBot(@Body('question') question: string, @Req() req: RequestWithAuth) {
    const { tenantId, accountId } = requireTenantScope(req.authContext!);
    return this.copilotService.generateSalesBotReply({ question, tenantId, accountId });
  }
}
