import { ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import { sql, type Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { isPlatformTenantId } from '../../core/auth/utils/tenant-boundary';

/**
 * AI Copilot RBAC (Core Pack 3, Axis 3).
 *
 * The copilot used to gather a full tenant snapshot (treasury balance,
 * supplier payables, inventory cost/profit, customer debt) for ANY
 * authenticated user and hand it to the LLM / local engine. Data is now
 * scoped by the actor's own permissions — the same keys the screens use:
 *
 *   treasury data        -> 'treasury'
 *   supplier payables    -> 'suppliers'
 *   profit / cost data   -> 'reports' | 'accounting' | 'canViewProfit'
 *   customer debt        -> 'customers' | 'accounts'
 *   sales totals         -> 'sales' | 'reports'
 *   stock levels         -> 'inventory' | 'products'
 *   expenses             -> 'accounting' | 'reports' | 'treasury'
 *
 * Role templates (frontend user-management.shared.ts): owner/admin and
 * operator hold every key above; the maximal cashier template holds
 * treasury/suppliers/customers/sales/inventory but NOT
 * reports/accounting/canViewProfit, so profit/cost stays hidden from a
 * default cashier. A tenant 'admin' role alone grants nothing here —
 * only the stored permissions (owner holds all of them) or a platform
 * super_admin bypass, mirroring PermissionsGuard.
 */
export interface AiDataScopes {
  treasury: boolean;
  suppliers: boolean;
  profitCost: boolean;
  customers: boolean;
  sales: boolean;
  inventory: boolean;
  expenses: boolean;
}

export function hasAiPermission(actor: AuthContext, ...keys: string[]): boolean {
  if (actor.role === 'super_admin' && isPlatformTenantId(actor.tenantId)) return true;
  const granted = actor.permissions ?? [];
  if (granted.includes('*')) return true;
  return keys.some((key) => granted.includes(key));
}

export function aiDataScopes(actor: AuthContext): AiDataScopes {
  return {
    treasury: hasAiPermission(actor, 'treasury'),
    suppliers: hasAiPermission(actor, 'suppliers'),
    profitCost: hasAiPermission(actor, 'reports', 'accounting', 'canViewProfit'),
    customers: hasAiPermission(actor, 'customers', 'accounts'),
    sales: hasAiPermission(actor, 'sales', 'reports'),
    inventory: hasAiPermission(actor, 'inventory', 'products'),
    expenses: hasAiPermission(actor, 'accounting', 'reports', 'treasury'),
  };
}

/** Domain names the actor may NOT see, for the LLM prompt + local engine. */
export function restrictedAiDomains(scopes: AiDataScopes): string[] {
  return (Object.keys(scopes) as Array<keyof AiDataScopes>).filter((key) => !scopes[key]);
}

const DOMAIN_INTENT_KEYWORDS: Record<keyof AiDataScopes, string[]> = {
  treasury: ['خزينة', 'خزنة', 'درج', 'سيولة', 'سيوله', 'نقدية', 'نقديه', 'treasury'],
  suppliers: ['مورد', 'توريد', 'supplier'],
  profitCost: ['ربح', 'أرباح', 'ارباح', 'كسبت', 'تكلفة', 'profit', 'cost'],
  customers: ['عميل', 'عملاء', 'ديون', 'مديونية', 'قسط', 'أقساط', 'اقساط', 'تحصيل'],
  sales: ['مبيعات', 'بيع', 'فواتير', 'sales'],
  inventory: ['مخزن', 'مخزون', 'نواقص', 'بضاعة', 'بضاعه', 'صنف', 'منتج', 'جرد'],
  expenses: ['مصروف', 'مصاريف', 'مصروفات', 'نفقات', 'صرفنا', 'نثريات'],
};

/**
 * When the question explicitly asks about a domain the actor cannot see,
 * answer with a clear refusal instead of a misleading zero / empty list.
 * Returns null when the question does not touch a restricted domain.
 */
export function restrictedDomainAnswer(question: string, scopes: AiDataScopes): string | null {
  const q = (question || '').toLowerCase();
  for (const domain of restrictedAiDomains(scopes) as Array<keyof AiDataScopes>) {
    if (DOMAIN_INTENT_KEYWORDS[domain].some((keyword) => q.includes(keyword))) {
      return 'لا تملك صلاحية الاطلاع على هذه البيانات. اطلب من مدير المنشأة منحك الصلاحية المناسبة ثم حاول مرة أخرى.';
    }
  }
  return null;
}

/** Knowledge-base mutations are settings management, never plain auth. */
export function assertCanManageKnowledge(actor: AuthContext): void {
  if (!hasAiPermission(actor, 'canManageSettings')) {
    throw new ForbiddenException('Missing required permissions: canManageSettings');
  }
}

/**
 * Monthly AI token cap per tenant.
 *
 * Default: 2,000,000 estimated tokens per tenant per calendar month,
 * overridable with the AI_MONTHLY_TOKEN_CAP_PER_TENANT env var
 * (set to 0 to disable the cap). Usage is estimated at ~4 chars/token
 * (the same estimate the knowledge chunker uses) plus a fixed output
 * allowance per call, and is charged BEFORE the provider call only when
 * an API key is configured — the local deterministic engine costs no
 * tokens and is never capped. The counter lives in the settings table
 * under `ai_token_usage_YYYY-MM` (no migration); the increment is a
 * single atomic upsert, and a charge that would cross the cap is rolled
 * back and refused with HTTP 429.
 */
export const AI_MONTHLY_TOKEN_CAP_PER_TENANT_DEFAULT = 2_000_000;

export function aiMonthlyTokenCap(): number {
  const raw = process.env.AI_MONTHLY_TOKEN_CAP_PER_TENANT;
  if (raw === undefined || raw.trim() === '') return AI_MONTHLY_TOKEN_CAP_PER_TENANT_DEFAULT;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : AI_MONTHLY_TOKEN_CAP_PER_TENANT_DEFAULT;
}

export function estimateAiTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}

export function aiTokenUsageKey(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `ai_token_usage_${now.getFullYear()}-${month}`;
}

/**
 * Charge `estimatedTokens` against the tenant's monthly cap.
 * Throws HttpException 429 with a clear message when the cap is crossed.
 */
export async function chargeAiTokenBudget(
  db: Kysely<Database>,
  tenantId: string,
  accountId: string | undefined,
  estimatedTokens: number,
): Promise<void> {
  const cap = aiMonthlyTokenCap();
  if (cap === 0 || estimatedTokens <= 0) return;
  const key = aiTokenUsageKey();
  const charge = Math.max(1, Math.floor(estimatedTokens));

  const result = await sql<{ value: string }>`
    INSERT INTO settings (tenant_id, account_id, key, value)
    VALUES (${tenantId}, ${accountId || 'default'}, ${key}, ${String(charge)})
    ON CONFLICT (tenant_id, key) DO UPDATE
      SET value = (COALESCE(NULLIF(settings.value, '')::bigint, 0) + ${charge})::text
    RETURNING value
  `.execute(db);
  const used = Number(result.rows[0]?.value || 0);

  if (used > cap) {
    // Roll the refused charge back so a later, smaller call can still fit
    // and the counter never counts calls that never reached the provider.
    await sql`
      UPDATE settings
      SET value = GREATEST(COALESCE(NULLIF(value, '')::bigint, 0) - ${charge}, 0)::text
      WHERE tenant_id = ${tenantId} AND key = ${key}
    `.execute(db);
    throw new HttpException(
      `تم تجاوز الحد الشهري لاستهلاك الذكاء الاصطناعي لهذه المنشأة (${cap.toLocaleString('en-US')} رمز). ` +
        'سيتجدد الحد مع بداية الشهر القادم، أو تواصل مع إدارة المنظومة لرفع الحد. ' +
        `(AI monthly token cap reached for this tenant: ${cap} tokens)`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
