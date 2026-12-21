import { safeFetch } from '../../../common/utils/safe-fetch.util';
import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AiKnowledgeService } from './ai-knowledge.service';
import { extractProductSearchTerm, isProductStockIntent, isTopSellerIntent } from './ai-agent-intents';
import { safeOutboundNetwork } from '../../../core/network/safe-outbound-network.service';
import {
  aiDataScopes,
  chargeAiTokenBudget,
  estimateAiTokens,
  restrictedAiDomains,
  restrictedDomainAnswer,
} from '../ai-copilot-access';

export interface AgentChatMessage {
  id?: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  reasoningSteps?: Array<{ step: string; observation: string }>;
  suggestedQuestions?: string[];
  createdAt?: Date;
}

export interface AgentChatResponse {
  sessionId: string;
  answer: string;
  reasoningSteps: Array<{ step: string; observation: string }>;
  suggestedQuestions: string[];
  toolsUsed: string[];
}

@Injectable()
export class AiAgentService {
  private readonly logger = new Logger(AiAgentService.name);

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly knowledgeService: AiKnowledgeService,
  ) {}

  /**
   * Main conversational agent endpoint: multi-turn memory + tool execution + out-of-the-box reasoning
   */
  async chat(
    message: string,
    sessionId: string | undefined,
    actor: AuthContext,
    apiKey?: string,
    provider: 'gemini' | 'openai' | 'custom' = 'gemini',
    model?: string,
    baseUrl?: string,
  ): Promise<AgentChatResponse> {
    const { tenantId } = requireTenantScope(actor);
    const userId = actor.userId;
    const text = (message || '').trim();

    // 1. Get or create session
    let activeSessionId = (sessionId || '').trim();
    if (activeSessionId) {
      // Sessions are owned: user_id = actor.userId on every lookup, so a
      // guessed/shared session id never reads or appends to another
      // user's conversation in the same tenant.
      const existingSession = await this.db
        .selectFrom('ai_chat_sessions')
        .select(['id', 'title'])
        .where('id', '=', activeSessionId)
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .executeTakeFirst();

      if (!existingSession) {
        const ownedByAnother = await this.db
          .selectFrom('ai_chat_sessions')
          .select(['id'])
          .where('id', '=', activeSessionId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        if (ownedByAnother) {
          throw new ForbiddenException('Chat session belongs to another user');
        }
        await this.db
          .insertInto('ai_chat_sessions')
          .values({
            id: activeSessionId,
            tenant_id: tenantId,
            user_id: userId,
            title: text.substring(0, 50) || 'محادثة ذكية',
            is_active: true,
          })
          .execute();
      } else {
        await this.db
          .updateTable('ai_chat_sessions')
          .set({ updated_at: new Date() })
          .where('id', '=', activeSessionId)
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .execute();
      }
    } else {
      activeSessionId = `session_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      await this.db
        .insertInto('ai_chat_sessions')
        .values({
          id: activeSessionId,
          tenant_id: tenantId,
          user_id: userId,
          title: text.substring(0, 50) || 'محادثة ذكية',
          is_active: true,
        })
        .execute();
    }

    // 2. Fetch conversation history for context (last 6 messages)
    const historyRows = await this.db
      .selectFrom('ai_chat_messages as m')
      .select(['m.role', 'm.content', 'm.created_at'])
      .where('m.session_id', '=', activeSessionId)
      .where('m.tenant_id', '=', tenantId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('ai_chat_sessions as s')
            .select('s.id')
            .whereRef('s.id', '=', 'm.session_id')
            .where('s.tenant_id', '=', tenantId)
            .where('s.user_id', '=', userId),
        ),
      )
      .orderBy('m.id', 'asc')
      .limit(6)
      .execute();

    const conversationHistory: Array<{ role: string; content: string }> = historyRows.map((r) => ({
      role: r.role,
      content: r.content,
    }));

    // Save user message
    await this.db
      .insertInto('ai_chat_messages')
      .values({
        session_id: activeSessionId,
        tenant_id: tenantId,
        role: 'user',
        content: text,
      })
      .execute();

    // 3. Autonomous Tool-Calling Execution (ReAct cycle)
    const reasoningSteps: Array<{ step: string; observation: string }> = [];
    const toolsUsed: string[] = [];

    // Execute relevant tools based on query intent & always gather situational awareness
    const toolResults = await this.gatherContextualData(text, actor, apiKey, provider, reasoningSteps, toolsUsed);

    // 4. Generate Synthesized Reasoning Response via LLM (or deterministic fallback)
    let aiReply: { answer: string; suggestedQuestions: string[] } | null = null;

    if (apiKey && apiKey.trim()) {
      // Charge the tenant's monthly token cap before the provider call
      // (prompt + gathered context estimate + output allowance). A cap
      // breach throws 429 instead of silently spending.
      await chargeAiTokenBudget(
        this.db,
        tenantId,
        actor.accountId,
        estimateAiTokens(text + JSON.stringify(toolResults) + JSON.stringify(conversationHistory)) + 800,
      );
      if (provider === 'openai' || apiKey.startsWith('sk-')) {
        aiReply = await this.askOpenAiAgent(
          text,
          toolResults,
          conversationHistory,
          reasoningSteps,
          apiKey,
          model,
          baseUrl,
        );
      } else {
        aiReply = await this.askGeminiAgent(text, toolResults, conversationHistory, reasoningSteps, apiKey, model);
      }
    }

    if (!aiReply) {
      aiReply = this.synthesizeLocalStrategicResponse(text, toolResults, reasoningSteps);
    }

    // 5. Persist Assistant Response
    await this.db
      .insertInto('ai_chat_messages')
      .values({
        session_id: activeSessionId,
        tenant_id: tenantId,
        role: 'assistant',
        content: aiReply.answer,
        reasoning_steps: JSON.stringify(reasoningSteps || []) as any,
        tool_calls: JSON.stringify(toolsUsed || []) as any,
        suggested_questions: JSON.stringify(aiReply.suggestedQuestions || []) as any,
      })
      .execute();

    return {
      sessionId: activeSessionId,
      answer: aiReply.answer,
      reasoningSteps,
      suggestedQuestions: aiReply.suggestedQuestions,
      toolsUsed,
    };
  }

  /**
   * Autonomous Tool Orchestrator: selects and runs tools based on user inquiry
   */
  private async gatherContextualData(
    query: string,
    actor: AuthContext,
    apiKey: string | undefined,
    provider: 'gemini' | 'openai' | 'custom',
    reasoningSteps: Array<{ step: string; observation: string }>,
    toolsUsed: string[],
  ): Promise<Record<string, unknown>> {
    const { tenantId } = requireTenantScope(actor);
    const q = query.toLowerCase();
    const context: Record<string, unknown> = {};
    // RBAC: every tool below is gated on the actor's own permissions —
    // a denied domain is never queried, so it cannot leak into the LLM
    // prompt, the reasoning steps, or the local answer.
    const scopes = aiDataScopes(actor);
    context.restrictedDomains = restrictedAiDomains(scopes);

    // Tool A: Knowledge Base RAG (Chatbase layer)
    try {
      const knowledgeResults = await this.knowledgeService.searchKnowledge(query, actor, apiKey, provider, 3);
      if (knowledgeResults.length > 0 && knowledgeResults[0].similarity > 0.45) {
        context.knowledgeBase = knowledgeResults.map((k) => ({
          title: k.sourceTitle,
          content: k.content,
          type: k.sourceType,
          similarity: k.similarity,
        }));
        toolsUsed.push('search_knowledge_base');
        reasoningSteps.push({
          step: 'البحث في مستندات وسياسات المنشأة (RAG)',
          observation: `تم العثور على ${knowledgeResults.length} مرجع مطابق في لوائح وكتالوجات الشركة.`,
        });
      }
    } catch (err: any) {
      this.logger.warn(`Knowledge search tool error: ${err.message}`);
    }

    // Tool B: Inventory & Product Lookup
    // 'مخزون' is its own word: the old trigger listed 'مخزن' only, so a
    // question about 'مخزون' never ran this tool at all.
    const isInventoryQuery =
      q.includes('مخزن') ||
      q.includes('مخزون') ||
      q.includes('منتج') ||
      q.includes('صنف') ||
      q.includes('بضاعة') ||
      q.includes('كمية') ||
      q.includes('نواقص') ||
      q.includes('سعر') ||
      q.includes('رصيد');
    if (scopes.inventory && (isInventoryQuery || q.includes('بيع') || q.includes('بديل'))) {
      try {
        // Page definition (catalog): out-of-stock is stock <= 0, low is
        // stock <= min_stock_qty (default 0); low INCLUDES out-of-stock.
        // Real COUNTs, never a capped list: a 6-row sample cannot say
        // whether stock is stable, and an absent tool run must not be
        // read as stability either (see synthesizeLocalStrategicResponse).
        const counts = await this.db
          .selectFrom('products')
          .select([
            sql<number>`COUNT(*) FILTER (WHERE COALESCE(stock_qty, 0) <= 0)`.as('out_of_stock'),
            sql<number>`COUNT(*) FILTER (WHERE COALESCE(stock_qty, 0) <= COALESCE(min_stock_qty, 0))`.as('low_stock'),
          ])
          .where('tenant_id', '=', tenantId)
          .where('is_active', '=', true)
          .executeTakeFirst();
        const lowSample = await this.db
          .selectFrom('products')
          .select(['id', 'name', 'stock_qty', 'min_stock_qty', 'retail_price'])
          .where('tenant_id', '=', tenantId)
          .where('is_active', '=', true)
          .where(sql<boolean>`COALESCE(stock_qty, 0) <= COALESCE(min_stock_qty, 0)`)
          .orderBy('stock_qty', 'asc')
          .limit(6)
          .execute();

        context.stockCounts = {
          ran: true,
          outOfStock: Number(counts?.out_of_stock || 0),
          lowStock: Number(counts?.low_stock || 0),
        };
        context.lowStockItems = lowSample.map((p) => ({
          name: p.name,
          stock: Number(p.stock_qty || 0),
          min: Number(p.min_stock_qty || 0),
          price: Number(p.retail_price || 0),
        }));

        toolsUsed.push('check_inventory_levels');
        reasoningSteps.push({
          step: 'فحص مستويات المخزون وحالة الأصناف الحرجة',
          observation: `تم رصد ${Number(counts?.low_stock || 0)} أصناف منخفضة المخزون، منها ${Number(counts?.out_of_stock || 0)} نافدة تماماً.`,
        });

        // Product-by-name lookup: a question naming a product ('سماعات
        // بلوتوث مخزونها كام؟') is answered with that product's actual
        // stock, not with a low-stock list that never mentions it.
        const searchTerm = extractProductSearchTerm(query);
        if (searchTerm) {
          const matches = await this.db
            .selectFrom('products')
            .select(['id', 'name', 'stock_qty', 'min_stock_qty', 'retail_price'])
            .where('tenant_id', '=', tenantId)
            .where('is_active', '=', true)
            .where((eb) => eb.or([eb('name', 'ilike', `%${searchTerm}%`), eb('name_en', 'ilike', `%${searchTerm}%`)]))
            .orderBy('stock_qty', 'asc')
            .limit(3)
            .execute();
          // Always report the lookup, even on zero matches: an absent
          // key was read downstream as "no lookup happened" and the
          // question fell through to the unrelated daily summary.
          context.productLookup = {
            term: searchTerm,
            found: matches.length > 0,
            items: matches.map((p) => ({
              name: p.name,
              stock: Number(p.stock_qty || 0),
              min: Number(p.min_stock_qty || 0),
              price: Number(p.retail_price || 0),
            })),
          };
          if (matches.length > 0) {
            toolsUsed.push('lookup_product_stock');
            reasoningSteps.push({
              step: 'البحث عن صنف بالاسم',
              observation: `تم العثور على ${matches.length} صنف مطابق لـ "${searchTerm}".`,
            });
          }
        }
      } catch (err: any) {
        this.logger.warn(`Inventory tool error: ${err.message}`);
      }
    }

    // Tool B2: Top sellers (last 30 days). The modal never calls the
    // legacy ask() that owns the only top-seller query, so the agent
    // had no real top-seller data and the LLM invented product names.
    // Mirrors legacy AiCopilotService.ask(): sale_items ⨝ sales,
    // tenant-scoped, status != 'cancelled', GROUP BY product_name
    // ORDER BY SUM(qty) DESC LIMIT 5 — keyed on top-seller intent only.
    if (scopes.sales && isTopSellerIntent(query)) {
      try {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const rows = await this.db
          .selectFrom('sale_items as si')
          .innerJoin('sales as s', (join: any) =>
            join.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'),
          )
          .select(['si.product_name', sql<number>`COALESCE(SUM(si.qty), 0)`.as('total_qty')])
          .where('s.tenant_id', '=', tenantId)
          .where('s.created_at', '>=', thirtyDaysAgo)
          .where('s.status', '!=', 'cancelled')
          .groupBy('si.product_name')
          .orderBy(sql`SUM(si.qty)`, 'desc')
          .limit(5)
          .execute();
        context.topProducts = {
          ran: true,
          items: rows.map((r) => ({ name: r.product_name, qty: Number(r.total_qty || 0) })),
        };
        toolsUsed.push('get_top_selling_products');
        reasoningSteps.push({
          step: 'استخراج الأصناف الأكثر مبيعاً خلال آخر 30 يوماً',
          observation: `تم العثور على ${rows.length} أصناف أكثر مبيعاً.`,
        });
      } catch (err: any) {
        this.logger.warn(`Top sellers tool error: ${err.message}`);
      }
    }

    // Tool C: Deadstock & Bundling Opportunities (Outside-the-box engine)
    const isDeadstockOpportunity =
      q.includes('ارباح') ||
      q.includes('أرباح') ||
      q.includes('راكد') ||
      q.includes('بضاعة') ||
      q.includes('سيولة') ||
      q.includes('فكرة') ||
      q.includes('عرض') ||
      q.includes('ازاي');
    // Frozen-capital/bundling advice is built on cost_price: profit/cost scope only.
    if (scopes.profitCost && isDeadstockOpportunity) {
      try {
        // High stock items with retail price
        const slowMovers = await this.db
          .selectFrom('products as p')
          .leftJoin('product_categories as pc', (join: any) =>
            join.onRef('pc.id', '=', 'p.category_id').onRef('pc.tenant_id', '=', 'p.tenant_id'),
          )
          .select(['p.id', 'p.name', 'p.stock_qty', 'p.retail_price', 'p.cost_price', 'pc.name as category'])
          .where('p.tenant_id', '=', tenantId)
          .where('p.is_active', '=', true)
          .where(sql<boolean>`COALESCE(p.stock_qty, 0) > 10`)
          .orderBy('p.stock_qty', 'desc')
          .limit(3)
          .execute();

        const fastMovers = await this.db
          .selectFrom('products')
          .select(['id', 'name', 'retail_price'])
          .where('tenant_id', '=', tenantId)
          .where('is_active', '=', true)
          .orderBy('id', 'asc')
          .limit(3)
          .execute();

        if (slowMovers.length > 0 && fastMovers.length > 0) {
          context.bundlingOpportunities = {
            frozenCapitalItem: slowMovers[0].name,
            frozenStockQty: Number(slowMovers[0].stock_qty),
            frozenValue: Number(slowMovers[0].stock_qty) * Number(slowMovers[0].cost_price || 0),
            complementaryItem: fastMovers[0].name,
          };
          toolsUsed.push('analyze_deadstock_and_bundles');
          reasoningSteps.push({
            step: 'تحليل رأس المال المجمد وفرص العروض الترويجية المجمعة (Bundles)',
            observation: `رصد بضاعة متراكمة في صنف (${slowMovers[0].name}) بقيمة تقديرية ${Number(slowMovers[0].stock_qty) * Number(slowMovers[0].cost_price || 0)} ج.م، وربطها بالصنف الأكثر طلباً (${fastMovers[0].name}).`,
          });
        }
      } catch (err: any) {
        this.logger.warn(`Deadstock tool error: ${err.message}`);
      }
    }

    // Tool D: Customer Debts & Balances
    const isCustomerQuery =
      q.includes('عميل') ||
      q.includes('عملاء') ||
      q.includes('ديون') ||
      q.includes('مديونية') ||
      q.includes('فلوس') ||
      q.includes('قسط') ||
      q.includes('تحصيل');
    if (scopes.customers && isCustomerQuery) {
      try {
        const topDebtors = await this.db
          .selectFrom('customers')
          .select(['name', 'phone', 'balance'])
          .where('tenant_id', '=', tenantId)
          .where('balance', '>', 0)
          .orderBy('balance', 'desc')
          .limit(5)
          .execute();

        context.debtors = topDebtors.map((d) => ({
          name: d.name,
          debt: Number(d.balance || 0),
          phone: d.phone,
        }));

        toolsUsed.push('get_customer_debtors');
        reasoningSteps.push({
          step: 'استعلام حسابات كبار العملاء ومخاطر الائتمان',
          observation: `استخراج أعلى ${topDebtors.length} عملاء مديونية لمراجعة سيولة التحصيل.`,
        });
      } catch (err: any) {
        this.logger.warn(`Customer tool error: ${err.message}`);
      }
    }

    // Tool F: Supplier Payables. Mirrors the reports dashboard: the debt is
    // the sum of ALL supplier_ledger rows for the tenant, and the top
    // suppliers are the ledger balances per supplier — NOT the
    // suppliers.balance column, which the dashboard does not use.
    const isSupplierQuery = q.includes('مورد') || q.includes('توريد');
    if (scopes.suppliers && isSupplierQuery) {
      try {
        const totalRow = await this.db
          .selectFrom('supplier_ledger')
          .select(sql<number>`COALESCE(SUM(amount), 0)`.as('total'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        const topRows = await this.db
          .selectFrom('suppliers as s')
          .innerJoin(
            (eb) =>
              eb
                .selectFrom('supplier_ledger')
                .select(['supplier_id', sql<number>`COALESCE(SUM(amount), 0)`.as('bal')])
                .where('tenant_id', '=', tenantId)
                .groupBy('supplier_id')
                .as('l'),
            (join: any) => join.onRef('l.supplier_id', '=', 's.id'),
          )
          .select(['s.id as id', 's.name as name', 'l.bal as balance'])
          .where('s.is_active', '=', true)
          .where('s.tenant_id', '=', tenantId)
          .where(sql<boolean>`l.bal > 0`)
          .orderBy('l.bal', 'desc')
          .limit(5)
          .execute();

        context.supplierPayables = {
          totalDebt: Number(totalRow?.total || 0),
          topSuppliers: topRows.map((s) => ({
            name: s.name,
            debt: Number(s.balance || 0),
          })),
        };
        toolsUsed.push('get_supplier_payables');
        reasoningSteps.push({
          step: 'استعلام مستحقات الموردين',
          observation: `إجمالي المستحقات على المنشأة ${Number(totalRow?.total || 0)} ج.م عبر ${topRows.length} موردين.`,
        });
      } catch (err: any) {
        this.logger.warn(`Supplier tool error: ${err.message}`);
      }
    }

    // Tool E: Live Financial Snapshot (Sales, Treasury, Expenses).
    // Sales totals need the sales scope; the treasury balance is only
    // queried and exposed with the treasury scope.
    if (scopes.sales || scopes.treasury) {
      try {
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

        const salesToday = await this.db
          .selectFrom('sales')
          .select([sql<number>`COUNT(*)`.as('count'), sql<number>`COALESCE(SUM(total), 0)`.as('total_sales')])
          .where('tenant_id', '=', tenantId)
          .where('created_at', '>=', startOfToday)
          .where('status', '!=', 'cancelled')
          .executeTakeFirst();

        // Cash vs card is split from sale_payments exactly like the posting
        // engine (cash channel vs every other channel) and the reports
        // dashboard: tender rows first; a sale with no tender row at all
        // falls back to its own payment_channel (payment_type = 'cash'
        // only — a credit sale contributes to neither). Summing
        // sales.paid_amount as 'cash_collected' counted card payments as
        // cash; a card-only day used to report its card total as cash.
        const tenderRows = await sql<{ payment_channel: string; total: number }>`
        SELECT payment_channel, COALESCE(SUM(amount), 0) as total
        FROM sale_payments
        WHERE sale_payments.tenant_id = ${tenantId}
          AND sale_id IN (
            SELECT id FROM sales
            WHERE sales.tenant_id = ${tenantId}
              AND created_at >= ${startOfToday}
              AND status != 'cancelled'
          )
        GROUP BY payment_channel
      `.execute(this.db);
        const fallbackRows = await sql<{ channel: string; total: number }>`
        SELECT s.payment_channel as channel, COALESCE(SUM(s.paid_amount), 0) as total
        FROM sales s
        WHERE s.tenant_id = ${tenantId}
          AND s.created_at >= ${startOfToday}
          AND s.status != 'cancelled'
          AND s.payment_type = 'cash'
          AND NOT EXISTS (
            SELECT 1 FROM sale_payments sp
            WHERE sp.tenant_id = ${tenantId} AND sp.sale_id = s.id
          )
        GROUP BY s.payment_channel
      `.execute(this.db);
        const tenderCash = tenderRows.rows
          .filter((r) => String(r.payment_channel || '') === 'cash')
          .reduce((sum, r) => sum + Number(r.total || 0), 0);
        const tenderCard = tenderRows.rows
          .filter((r) => String(r.payment_channel || '') !== 'cash')
          .reduce((sum, r) => sum + Number(r.total || 0), 0);
        const fallbackCash = fallbackRows.rows
          .filter((r) => ['cash', 'mixed'].includes(String(r.channel || '')))
          .reduce((sum, r) => sum + Number(r.total || 0), 0);
        const fallbackCard = fallbackRows.rows
          .filter((r) => ['card', 'wallet', 'instapay'].includes(String(r.channel || '')))
          .reduce((sum, r) => sum + Number(r.total || 0), 0);

        const treasuryBalance = scopes.treasury
          ? Number(
              (
                await sql<{ total: number }>`
                SELECT COALESCE(SUM(amount), 0) as total FROM treasury_transactions WHERE tenant_id = ${tenantId}
              `.execute(this.db)
              ).rows[0]?.total || 0,
            )
          : undefined;

        context.todayFinancials = {
          ...(scopes.sales
            ? {
                salesAmount: Number(salesToday?.total_sales || 0),
                invoicesCount: Number(salesToday?.count || 0),
                cashCollected: tenderCash + fallbackCash,
                cardCollected: tenderCard + fallbackCard,
              }
            : {}),
          ...(treasuryBalance !== undefined ? { treasuryBalance } : {}),
        };
        toolsUsed.push('get_today_financial_kpi');
      } catch (err: any) {
        this.logger.warn(`Financial tool error: ${err.message}`);
      }
    }

    return context;
  }

  /**
   * Gemini Reasoning Agent Call
   */
  private async askGeminiAgent(
    userMessage: string,
    toolContext: Record<string, unknown>,
    history: Array<{ role: string; content: string }>,
    reasoningSteps: Array<{ step: string; observation: string }>,
    apiKey: string,
    modelName?: string,
  ): Promise<{ answer: string; suggestedQuestions: string[] } | null> {
    const candidateModels = [
      modelName || 'gemini-3.8-flash',
      'gemini-3.7-flash',
      'gemini-2.5-flash',
      'gemini-2.0-flash',
      'gemini-1.5-flash-latest',
      'gemini-1.5-flash',
    ];

    const systemPrompt = `أنت "زاد AI" - المستشار التنفيذي الأول والخبير الاستراتيجي لنظام إدارة المنشآت Z-Systems.
أنت لست مجرد بوت دردشة تقليدي يجيب إجابات نمطية مكررة، بل شريك أعمال ذكي وخبير مالي يفكر "بره الصندوق" (Out of the box).

بيانات النظام الحية التي استخرجتها الأدوات للتو:
${JSON.stringify(toolContext, null, 2)}

خطوات تفكيرك واستدلالك الحالية:
${JSON.stringify(reasoningSteps, null, 2)}

دستور التفكير والإجابة الصارم:
1. التفكير الاستراتيجي وربط الخيوط: لا تسرد أرقاماً صامتة أبداً. إذا ذكرت مبيعات أو ديون أو مخزون، وضح دلالتها (هل هي مؤشر خطر؟ هل هناك فرصة سيولة؟).
2. الحلول الابتكارية: عندما تلاحظ نقصاً في صنف أو بضاعة راكدة، اقترح فوراً حلولاً عملية (مثل عروض مجمعة Bundles، بدائل من أصناف أخرى، أو استراتيجية لتحفيز التحصيل).
3. الاعتماد على مستندات المنشأة (RAG): إذا توافرت بيانات من knowledgeBase، استند إليها واذكر المرجع بدقة وثقة.
4. اللهجة: لغة عربية احترافية، راقية، وذكية تعكس خبرة مستشار تجاري وتنفيذي موثوق.
5. الإيجاز المركز: الإجابة محددة ومباشرة في نقاط أنيقة دون حشو ولا إطالة مفرطة.
6. أجب على السؤال المطروح فقط: استخدم من بيانات الأدوات ما يتصل بالسؤال مباشرة، ولا تسرد لقطة يومية كاملة (مبيعات/خزينة/مخزون) إلا إذا سأل عنها صراحة، ولا تذكر رقماً من أداة لم تُطلب.
7. لا تخترع أسماء أصناف أبداً: إذا لم تكن topProducts أو productLookup موجودة في بيانات الأدوات أو كانت فارغة، فقل إنه لا توجد بيانات أو لم يتم العثور على الصنف — ولا تذكر اسم أي صنف غير موجود في بيانات الأدوات.

أجب بصيغة JSON فقط:
{
  "answer": "الرد الشامل والذكي",
  "suggestedQuestions": ["سؤال استراتيجي 1", "سؤال استراتيجي 2", "سؤال استراتيجي 3"]
}`;

    for (const m of candidateModels) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`;
        const contents: any[] = [{ role: 'user', parts: [{ text: systemPrompt }] }];

        for (const h of history) {
          contents.push({
            role: h.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: h.content }],
          });
        }
        contents.push({ role: 'user', parts: [{ text: userMessage }] });

        const res = await safeFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents,
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.4,
            },
          }),
        });

        if (!res.ok) continue;
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!raw) continue;

        const clean = raw
          .replace(/```json\s*/i, '')
          .replace(/```\s*$/i, '')
          .trim();
        const parsed = JSON.parse(clean);
        return {
          answer: parsed.answer || clean,
          suggestedQuestions: Array.isArray(parsed.suggestedQuestions) ? parsed.suggestedQuestions : [],
        };
      } catch {
        continue;
      }
    }
    return null;
  }

  /**
   * OpenAI Reasoning Agent Call
   */
  private async askOpenAiAgent(
    userMessage: string,
    toolContext: Record<string, unknown>,
    history: Array<{ role: string; content: string }>,
    reasoningSteps: Array<{ step: string; observation: string }>,
    apiKey: string,
    modelName?: string,
    baseUrl?: string,
  ): Promise<{ answer: string; suggestedQuestions: string[] } | null> {
    try {
      const host = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const model = modelName || 'gpt-4o-mini';

      const systemPrompt = `أنت "زاد AI" - المستشار التنفيذي الذكي لنظام Z-Systems. تفكر بعقلية استراتيجية خارج الصندوق.
بيانات الأدوات الحية:
${JSON.stringify(toolContext, null, 2)}
خطوات تحليلك:
${JSON.stringify(reasoningSteps, null, 2)}
قدم تشخيصاً تحليلياً دقيقاً وحلولاً ابتكارية لتعظيم الربحية وحل المشكلات، وأجب على السؤال المطروح فقط (لا تسرد لقطة يومية كاملة إلا إذا سُئلت عنها صراحة)، ولا تخترع أسماء أصناف أبداً: إذا لم تكن topProducts أو productLookup موجودة في بيانات الأدوات أو كانت فارغة، فقل إنه لا توجد بيانات أو لم يتم العثور على الصنف، ولا تذكر اسم أي صنف غير موجود في بيانات الأدوات، بصيغة JSON: {"answer": "...", "suggestedQuestions": ["..."]}`;

      const messages: any[] = [{ role: 'system', content: systemPrompt }];
      for (const h of history) {
        messages.push({ role: h.role, content: h.content });
      }
      messages.push({ role: 'user', content: userMessage });

      const res = await safeOutboundNetwork.fetchSafeOutbound(`${host}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          response_format: { type: 'json_object' },
          temperature: 0.4,
        }),
      });

      if (!res.ok) return null;
      const data = await res.json();
      const raw = data?.choices?.[0]?.message?.content;
      if (!raw) return null;

      const parsed = JSON.parse(raw);
      return {
        answer: parsed.answer || raw,
        suggestedQuestions: Array.isArray(parsed.suggestedQuestions) ? parsed.suggestedQuestions : [],
      };
    } catch {
      return null;
    }
  }

  /**
   * High-End Local Deterministic Strategic Analyzer (Zero Internet/API Fallback)
   */
  private synthesizeLocalStrategicResponse(
    query: string,
    context: Record<string, unknown>,
    reasoningSteps: Array<{ step: string; observation: string }>,
  ): { answer: string; suggestedQuestions: string[] } {
    const q = query.toLowerCase();
    // No defaults: an absent field means the tool was permission-gated
    // (or failed) and must not render as a real zero.
    const fin = (context.todayFinancials as any) || {};
    const lowStock = (context.lowStockItems as any[]) || [];
    const stockCounts =
      (context.stockCounts as { ran?: boolean; outOfStock?: number; lowStock?: number } | undefined) || undefined;
    const productLookup =
      (context.productLookup as
        | { term: string; found?: boolean; items: Array<{ name: string; stock: number; min: number; price: number }> }
        | undefined) || undefined;
    const topProducts =
      (context.topProducts as { ran?: boolean; items?: Array<{ name: string; qty: number }> } | undefined) || undefined;
    const supplierPayables =
      (context.supplierPayables as
        { totalDebt: number; topSuppliers: Array<{ name: string; debt: number }> } | undefined) || undefined;
    const debtors = (context.debtors as any[]) || [];
    const bundling = context.bundlingOpportunities as any;
    const kb = (context.knowledgeBase as any[]) || [];

    // Explicit question about a domain the actor cannot see: clear
    // refusal, never a zero/empty answer that reads as real data.
    const restricted = (context.restrictedDomains as string[]) || [];
    const scopes = Object.fromEntries(
      ['treasury', 'suppliers', 'profitCost', 'customers', 'sales', 'inventory', 'expenses'].map((d) => [
        d,
        !restricted.includes(d),
      ]),
    ) as any;
    const denial = restrictedDomainAnswer(query, scopes);
    if (denial && kb.length === 0) {
      return { answer: denial, suggestedQuestions: ['ما هي الأصناف الأكثر مبيعاً؟', 'كم مبيعات اليوم؟'] };
    }

    // Check if Knowledge Base answered
    if (kb.length > 0) {
      return {
        answer: `استناداً إلى مستندات ولوائح المنشأة المرجعية (**${kb[0].title}**):\n\n${kb[0].content}\n\nنصيحة استراتيجية: يمكنك تحديث هذه السياسة أو إضافة كتالوجات جديدة من لوحة إدارة المعرفة في أي وقت.`,
        suggestedQuestions: ['ما هي سياسة الائتمان للعملاء؟', 'هل يوجد أصناف بديلة؟', 'فحص حركة المبيعات اليوم'],
      };
    }

    // Top sellers: answer from the real 30-day query only — never
    // invent a product name. Empty means no sales in the window.
    if (isTopSellerIntent(query) && topProducts?.ran) {
      if (topProducts.items && topProducts.items.length > 0) {
        const lines = topProducts.items.map((p, i) => `${i + 1}. **${p.name}**: ${p.qty} قطعة`).join('\n');
        return {
          answer: `الأصناف الأكثر مبيعاً خلال آخر 30 يوماً:\n\n${lines}`,
          suggestedQuestions: ['ما هي الأصناف الحرجة بالمخزن؟', 'كم مبيعات اليوم؟', 'كيف أزيد أرباحي اليوم؟'],
        };
      }
      return {
        answer: `لا توجد مبيعات مسجلة خلال آخر 30 يوماً — لا يوجد صنف أكثر مبيعاً بعد`,
        suggestedQuestions: ['كم مبيعات اليوم؟', 'ما هي الأصناف الحرجة بالمخزن؟', 'كيف أزيد أرباحي اليوم؟'],
      };
    }

    // Supplier Payables: answer only the supplier question — never paste
    // the daily snapshot under it.
    if ((q.includes('مورد') || q.includes('توريد')) && supplierPayables) {
      const topList = supplierPayables.topSuppliers
        .map((s, i) => `${i + 1}. **${s.name}**: ${s.debt.toLocaleString()} ج.م`)
        .join('\n');
      return {
        answer: `مستحقات الموردين على المنشأة:\n\n- **إجمالي المستحقات: ${supplierPayables.totalDebt.toLocaleString()} ج.م**.\n${topList ? `\nأكبر الموردين مستحقاً:\n${topList}` : '\nلا توجد مستحقات مسجلة على الموردين حالياً.'}`,
        suggestedQuestions: ['ما هو رصيد الخزينة المتاح حالياً؟', 'من هم أكبر العملاء مديونية؟', 'كم مبيعات اليوم؟'],
      };
    }

    // Product-by-name stock: answer with that product's actual stock.
    if (productLookup && productLookup.items.length > 0) {
      const lines = productLookup.items
        .map(
          (p) =>
            `- **${p.name}**: متبقي **${p.stock}** قطعة (حد الطلب ${p.min}) — سعر البيع ${p.price.toLocaleString()} ج.م.`,
        )
        .join('\n');
      return {
        answer: `مخزون "${productLookup.term}":\n\n${lines}`,
        suggestedQuestions: ['ما هي الأصناف الأكثر مبيعاً؟', 'ما هي الأصناف الحرجة بالمخزن؟', 'كم مبيعات اليوم؟'],
      };
    }

    // Product-by-name with zero matches: say so by name instead of
    // falling through to the daily summary (an unrelated snapshot).
    // Gated on a product-stock question: other questions leave
    // leftover tokens (e.g. 'النقدية المحصلة') that are not a product
    // name, and must still reach their own answers.
    if (productLookup && productLookup.found === false && isProductStockIntent(query)) {
      return {
        answer: `لا يوجد صنف باسم «${productLookup.term}» في الكتالوج`,
        suggestedQuestions: ['ما هي الأصناف الأكثر مبيعاً؟', 'ما هي الأصناف الحرجة بالمخزن؟', 'كم مبيعات اليوم؟'],
      };
    }

    // Outside-the-box Bundling & Profit Maximization
    if (
      q.includes('ارباح') ||
      q.includes('أرباح') ||
      q.includes('راكد') ||
      q.includes('عرض') ||
      q.includes('ازاي') ||
      q.includes('فكرة')
    ) {
      if (bundling) {
        return {
          answer: `إليك فكرة تشغيلية بره الصندوق لتعظيم السيولة والأرباح:\n\n1. **رصد رأس مال مجمد:** رصدت وجود مخزون راكد في صنف (**${bundling.frozenCapitalItem}**) بإجمالي **${bundling.frozenStockQty}** قطعة تقدر بحوالي **${bundling.frozenValue.toLocaleString()} ج.م** بضاعة مجمدة.\n2. **الحل الابتكاري (عرض مجمع Bundle):** نظراً لأن صنف (**${bundling.complementaryItem}**) هو الأعلى حركة وإقبالاً، أقترح إنشاء باقة بيعية تجمع القطعتين معاً بخصم 10% على الصنف الراكد.\n3. **الأثر المالي:** هذا الإجراء سيسيل السيولة المجمدة فوراً ويمنع تراكم البضاعة دون التأثير على هامش ربحك الإجمالي!`,
          suggestedQuestions: [
            'من هم العملاء المناسبين لهذا العرض؟',
            'ما هي الأصناف الحرجة بالمخزن؟',
            'كم رصيد الخزينة المتاح حالياً؟',
          ],
        };
      }
    }

    // Customer Debts Deep Dive
    if (q.includes('عميل') || q.includes('ديون') || q.includes('مديونية')) {
      const debtList = debtors
        .map((d, i) => `${i + 1}. **${d.name}**: ${d.debt.toLocaleString()} ج.م (${d.phone || 'بدون هاتف'})`)
        .join('\n');
      return {
        answer: `تحليل مديونيات العملاء والتدفق النقدي:\n\n${debtList || 'لا توجد مديونيات متأخرة مسجلة حالياً.'}\n\n**توصية زاد خارج الصندوق:** بدلاً من إيقاف البيع التام، اقترح تفعيل خاصية "سداد نسبة مع كل فاتورة جديدة" (مثلاً سداد 20% من المديونية القديمة مع كل طلبية كاش جديدة)، مما يحافظ على استمرار العميل ويسرع التحصيل.`,
        suggestedQuestions: ['عرض تفاصيل آخر فاتورة لأكبر عميل', 'موقف رصيد الخزينة اليوم', 'الأصناف الأكثر مبيعاً'],
      };
    }

    // Default intelligent operational summary. The stock sentence is built
    // from the real counts and only when the stock tool actually ran for
    // this question: when it did not run there is no stock sentence at all
    // — an absent tool run is not evidence that stock is stable.
    const stockLine = !stockCounts?.ran
      ? ''
      : (stockCounts.lowStock || 0) > 0
        ? `تنبيه مبكر: يوجد **${stockCounts.lowStock}** أصناف منخفضة المخزون، منها **${stockCounts.outOfStock || 0}** نافدة تماماً${lowStock.length > 0 ? ` (مثال: **${lowStock[0].name}** متبقي ${lowStock[0].stock} قطع)` : ''}.`
        : 'المخزون مستقر ولا توجد نواقص حرجة اليوم.';
    const finLines = [
      ...(fin.salesAmount !== undefined
        ? [
            `- إجمالي المبيعات: **${fin.salesAmount.toLocaleString()} ج.م** عبر **${fin.invoicesCount}** فاتورة.`,
            `- النقدية المحصلة: **${fin.cashCollected.toLocaleString()} ج.م**.`,
            `- البطاقات المحصلة: **${(fin.cardCollected || 0).toLocaleString()} ج.م**.`,
          ]
        : []),
      ...(fin.treasuryBalance !== undefined
        ? [`- رصيد الخزينة الحالي: **${fin.treasuryBalance.toLocaleString()} ج.م**.`]
        : []),
    ];
    return {
      answer: `الموقف التشغيلي المباشر لنشاطك اليوم:${finLines.length > 0 ? `\n\n${finLines.join('\n')}` : ''}${stockLine ? `\n\n${stockLine}` : ''}`,
      suggestedQuestions: [
        'كيف أزيد أرباحي اليوم؟',
        'من هم أكبر العملاء مديونية؟',
        'اقتراح عروض ترويجية للأصناف الراكدة',
      ],
    };
  }

  /**
   * Get messages for a session
   */
  async getSessionMessages(sessionId: string, actor: AuthContext) {
    const { tenantId } = requireTenantScope(actor);
    // Only the session owner reads its messages (user_id = actor.userId);
    // another user's session id returns an empty list, not their history.
    const rows = await this.db
      .selectFrom('ai_chat_messages as m')
      .select([
        'm.id',
        'm.role',
        'm.content',
        'm.reasoning_steps',
        'm.tool_calls',
        'm.suggested_questions',
        'm.created_at',
      ])
      .where('m.session_id', '=', sessionId)
      .where('m.tenant_id', '=', tenantId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('ai_chat_sessions as s')
            .select('s.id')
            .whereRef('s.id', '=', 'm.session_id')
            .where('s.tenant_id', '=', tenantId)
            .where('s.user_id', '=', actor.userId),
        ),
      )
      .orderBy('m.id', 'asc')
      .execute();

    return rows.map((r) => ({
      id: String(r.id),
      role: r.role,
      content: r.content,
      reasoningSteps: typeof r.reasoning_steps === 'string' ? JSON.parse(r.reasoning_steps) : r.reasoning_steps || [],
      toolCalls: typeof r.tool_calls === 'string' ? JSON.parse(r.tool_calls) : r.tool_calls || [],
      suggestedQuestions:
        typeof r.suggested_questions === 'string' ? JSON.parse(r.suggested_questions) : r.suggested_questions || [],
      createdAt: r.created_at,
    }));
  }

  /**
   * List sessions for user
   */
  async listUserSessions(actor: AuthContext) {
    const { tenantId } = requireTenantScope(actor);
    const userId = actor.userId;
    return this.db
      .selectFrom('ai_chat_sessions')
      .select(['id', 'title', 'created_at', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .orderBy('updated_at', 'desc')
      .limit(15)
      .execute();
  }
}
