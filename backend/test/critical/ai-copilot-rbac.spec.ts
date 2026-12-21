/* AI Copilot RBAC / session ownership / token cap (Core Pack 3, Axis 3).
 *
 * Real code against a fresh PGlite db:
 * - ask() snapshot is permission-scoped: an actor without
 *   treasury/suppliers/reports/accounting/canViewProfit never receives
 *   treasuryBalance, supplierDebt or inventoryCost (metrics or answer),
 *   and an explicit treasury question gets a clear refusal, not a zero.
 * - owner-permission actor still receives every domain (no lockout).
 * - tenant 'admin' role with no permissions gets NO bypass; platform
 *   super_admin does.
 * - agent chat sessions are owned by user_id: another user in the same
 *   tenant cannot append to or read the session.
 * - knowledge mutations require canManageSettings at the service layer.
 * - monthly token cap: charge over the cap throws 429, rolls the refused
 *   charge back, and is per-tenant.
 */
import assert from 'node:assert';
import { Kysely, sql } from 'kysely';
import { freshPGlite } from '../helpers/pglite-clone';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { AiCopilotAsk } from '../../src/modules/ai-copilot/ai-copilot/ai-copilot-ask';
import { AiAgentService } from '../../src/modules/ai-copilot/services/ai-agent.service';
import { AiKnowledgeService } from '../../src/modules/ai-copilot/services/ai-knowledge.service';
import { aiDataScopes, aiMonthlyTokenCap, chargeAiTokenBudget } from '../../src/modules/ai-copilot/ai-copilot-access';
import { SUPER_ADMIN_PERMISSIONS } from '../../src/core/auth/constants/super-admin-permissions';

const TENANT = 't1';
const actor = (userId: number, permissions: string[], role = 'cashier'): any => ({
  userId,
  sessionId: `s${userId}`,
  username: `u${userId}`,
  role,
  permissions,
  tenantId: TENANT,
  accountId: 'a1',
});
// Default cashier template (subset relevant here): has treasury/suppliers
// by template design, but never reports/accounting/canViewProfit.
const CASHIER = actor(2, ['sales', 'inventory', 'customers', 'products']);
// Owner holds every permission key (activation seeds SUPER_ADMIN_PERMISSIONS).
const OWNER = actor(1, [...SUPER_ADMIN_PERMISSIONS], 'admin');

async function setup() {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  await sql`CREATE TABLE settings (tenant_id VARCHAR(50) NOT NULL, account_id VARCHAR(50), key TEXT NOT NULL, value TEXT NOT NULL DEFAULT '', UNIQUE (tenant_id, key))`.execute(
    db,
  );
  await sql`CREATE TABLE sales (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), total NUMERIC DEFAULT 0, paid_amount NUMERIC DEFAULT 0, status TEXT DEFAULT 'posted', payment_type TEXT DEFAULT 'cash', payment_channel TEXT DEFAULT 'cash', created_at TIMESTAMPTZ DEFAULT now())`.execute(
    db,
  );
  await sql`CREATE TABLE sale_items (tenant_id text, id SERIAL PRIMARY KEY, sale_id INTEGER, product_name TEXT, qty NUMERIC DEFAULT 0, line_total NUMERIC DEFAULT 0)`.execute(
    db,
  );
  await sql`CREATE TABLE sale_payments (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), sale_id INTEGER, payment_channel TEXT, amount NUMERIC DEFAULT 0)`.execute(
    db,
  );
  await sql`CREATE TABLE customers (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), name TEXT, phone TEXT, balance NUMERIC DEFAULT 0)`.execute(
    db,
  );
  await sql`CREATE TABLE expenses (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), title TEXT, amount NUMERIC DEFAULT 0, expense_date TIMESTAMPTZ DEFAULT now(), cancelled_at TIMESTAMPTZ)`.execute(
    db,
  );
  await sql`CREATE TABLE suppliers (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), name TEXT, phone TEXT, balance NUMERIC DEFAULT 0, is_active BOOLEAN DEFAULT true)`.execute(
    db,
  );
  await sql`CREATE TABLE supplier_ledger (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), supplier_id INTEGER, amount NUMERIC DEFAULT 0)`.execute(
    db,
  );
  await sql`CREATE TABLE treasury_transactions (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), amount NUMERIC DEFAULT 0)`.execute(
    db,
  );
  await sql`CREATE TABLE customer_installments (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), amount NUMERIC DEFAULT 0, paid_amount NUMERIC DEFAULT 0, status TEXT, due_date TIMESTAMPTZ)`.execute(
    db,
  );
  await sql`CREATE TABLE products (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), name TEXT, name_en TEXT, barcode TEXT, category_id INTEGER, stock_qty NUMERIC DEFAULT 0, min_stock_qty NUMERIC DEFAULT 0, retail_price NUMERIC DEFAULT 0, cost_price NUMERIC DEFAULT 0, notes TEXT, is_active BOOLEAN DEFAULT true)`.execute(
    db,
  );
  await sql`CREATE TABLE product_categories (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), name TEXT)`.execute(db);
  await sql`CREATE TABLE ai_chat_sessions (id TEXT PRIMARY KEY, tenant_id VARCHAR(50), user_id INTEGER, title TEXT, is_active BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`.execute(
    db,
  );
  await sql`CREATE TABLE ai_chat_messages (id SERIAL PRIMARY KEY, session_id TEXT, tenant_id VARCHAR(50), role TEXT, content TEXT, reasoning_steps JSONB, tool_calls JSONB, suggested_questions JSONB, created_at TIMESTAMPTZ DEFAULT now())`.execute(
    db,
  );
  await sql`CREATE TABLE ai_knowledge_sources (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), title TEXT, source_type TEXT, content_hash TEXT, raw_text TEXT, file_url TEXT, file_size INTEGER DEFAULT 0, status TEXT, chunk_count INTEGER DEFAULT 0, token_count INTEGER DEFAULT 0, metadata JSONB, created_by INTEGER, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`.execute(
    db,
  );
  await sql`CREATE TABLE ai_knowledge_chunks (id SERIAL PRIMARY KEY, tenant_id VARCHAR(50), source_id INTEGER, chunk_index INTEGER, content TEXT, embedding JSONB, token_count INTEGER DEFAULT 0, metadata JSONB, created_at TIMESTAMPTZ DEFAULT now())`.execute(
    db,
  );

  // Distinctive numbers that must never leak to the restricted actor.
  await sql`INSERT INTO treasury_transactions (tenant_id, amount) VALUES (${TENANT}, 777001)`.execute(db);
  await sql`INSERT INTO suppliers (tenant_id, name, phone, balance) VALUES (${TENANT}, 'SecretSupplier', '0100', 555001)`.execute(
    db,
  );
  await sql`INSERT INTO supplier_ledger (tenant_id, supplier_id, amount) VALUES (${TENANT}, 1, 555001)`.execute(db);
  await sql`INSERT INTO products (tenant_id, name, stock_qty, min_stock_qty, retail_price, cost_price) VALUES (${TENANT}, 'Widget', 10, 1, 100, 44401)`.execute(
    db,
  );
  await sql`INSERT INTO sales (tenant_id, total, paid_amount) VALUES (${TENANT}, 1000, 1000)`.execute(db);
  return db;
}

async function main() {
  // Scope mapping / lockout checks (pure).
  const cashierScopes = aiDataScopes(
    actor(2, [
      'sales',
      'kitchen',
      'cashDrawer',
      'customers',
      'suppliers',
      'accounts',
      'purchases',
      'products',
      'returns',
      'deliveryReps',
      'treasury',
      'dashboard',
      'inventory',
    ]),
  );
  assert.equal(cashierScopes.profitCost, false, 'default cashier must not see profit/cost');
  const ownerScopes = aiDataScopes(OWNER);
  assert.ok(Object.values(ownerScopes).every(Boolean), 'owner permissions must open every domain');
  const bareAdmin = aiDataScopes(actor(9, [], 'admin'));
  assert.ok(
    Object.values(bareAdmin).every((v) => !v),
    'tenant admin role alone must not bypass',
  );
  const platformSuper = aiDataScopes({ ...actor(9, [], 'super_admin'), tenantId: 'zs' });
  assert.ok(Object.values(platformSuper).every(Boolean), 'platform super_admin bypasses');

  const db = await setup();
  const logger: any = { warn: () => undefined, log: () => undefined, error: () => undefined };
  const ask = new AiCopilotAsk(db as any, logger, {
    getEffectiveAiConfig: async () => ({ provider: 'gemini' as const, apiKey: null, model: 'm' }),
    askOpenAi: async () => null,
  });

  // Restricted actor: general overview contains no restricted domains.
  const restricted = await ask.ask('اديني نبذة عامة', CASHIER);
  const metrics: any = restricted.metrics;
  assert.equal(metrics.treasuryBalance, undefined, 'treasury must be absent without treasury permission');
  assert.equal(metrics.supplierDebt, undefined, 'supplier debt must be absent without suppliers permission');
  assert.equal(metrics.inventoryCost, undefined, 'inventory cost must be absent without profit/cost permission');
  assert.equal(metrics.todayExpenses, undefined, 'expenses must be absent without accounting/reports/treasury');
  assert.ok(!restricted.answer.includes('777'), 'answer must not contain the treasury balance');
  assert.ok(!restricted.answer.includes('555'), 'answer must not contain supplier debt');
  assert.ok(!restricted.answer.includes('444'), 'answer must not contain inventory cost');

  // Explicit restricted question: clear refusal, not a zero.
  const treasuryAsk = await ask.ask('رصيد الخزينة كام؟', CASHIER);
  assert.ok(treasuryAsk.answer.includes('لا تملك صلاحية'), 'treasury question must be refused clearly');
  const supplierAsk = await ask.ask('مستحقات الموردين كام؟', CASHIER);
  assert.ok(supplierAsk.answer.includes('لا تملك صلاحية'), 'supplier question must be refused clearly');

  // Owner: every domain present (no lockout).
  const ownerRes = await ask.ask('اديني نبذة عامة', OWNER);
  const ownerMetrics: any = ownerRes.metrics;
  assert.equal(Number(ownerMetrics.treasuryBalance), 777001);
  assert.equal(Number(ownerMetrics.supplierDebt), 555001);
  assert.equal(Number(ownerMetrics.inventoryCost), 444010);

  // Agent sessions are owned by user_id.
  const knowledge = new AiKnowledgeService(db as any);
  const agent = new AiAgentService(db as any, knowledge);
  const first = await agent.chat('كم مبيعات اليوم؟', undefined, OWNER);
  assert.ok(first.sessionId);
  await assert.rejects(
    () => agent.chat('كم مبيعات اليوم؟', first.sessionId, CASHIER),
    /another user/,
    'another user must not append to the owner session',
  );
  const otherView = await agent.getSessionMessages(first.sessionId, CASHIER);
  assert.equal(otherView.length, 0, 'another user must not read the owner session messages');
  const ownView = await agent.getSessionMessages(first.sessionId, OWNER);
  assert.ok(ownView.length >= 2, 'owner reads own session messages');
  const cashierSessions = await agent.listUserSessions(CASHIER);
  assert.equal(cashierSessions.length, 0, 'session list is per-user');

  // Agent supplier tool is permission-gated.
  const supplierChat = await agent.chat('مستحقات الموردين كام؟', undefined, CASHIER);
  assert.ok(!supplierChat.toolsUsed.includes('get_supplier_payables'));
  assert.ok(!supplierChat.answer.includes('555'), 'agent answer must not leak supplier debt');
  const ownerSupplierChat = await agent.chat('مستحقات الموردين كام؟', undefined, OWNER);
  assert.ok(ownerSupplierChat.toolsUsed.includes('get_supplier_payables'));

  // Knowledge mutations require canManageSettings at the service layer.
  await assert.rejects(
    () => knowledge.addSource({ title: 'Policy', rawText: 'secret policy text' }, CASHIER),
    /canManageSettings/,
  );
  await assert.rejects(() => knowledge.deleteSource(1, CASHIER), /canManageSettings/);
  await assert.rejects(() => knowledge.autoIndexProducts(CASHIER), /canManageSettings/);
  const added = await knowledge.addSource({ title: 'Policy', rawText: 'public policy text for staff' }, OWNER);
  assert.ok(added.id > 0, 'owner (canManageSettings) can add knowledge');

  // Monthly token cap: enforced, rolled back, per-tenant.
  process.env.AI_MONTHLY_TOKEN_CAP_PER_TENANT = '100';
  try {
    assert.equal(aiMonthlyTokenCap(), 100);
    await chargeAiTokenBudget(db as any, TENANT, 'a1', 60);
    await assert.rejects(
      () => chargeAiTokenBudget(db as any, TENANT, 'a1', 60),
      (err: any) => err?.status === 429 && String(err?.message).includes('الحد الشهري'),
      'over-cap charge must throw a clear 429',
    );
    const row = await db.selectFrom('settings').select(['value']).where('tenant_id', '=', TENANT).executeTakeFirst();
    assert.equal(Number(row?.value), 60, 'refused charge must be rolled back');
    await chargeAiTokenBudget(db as any, 'other-tenant', 'a1', 90);
    await chargeAiTokenBudget(db as any, TENANT, 'a1', 40);
  } finally {
    delete process.env.AI_MONTHLY_TOKEN_CAP_PER_TENANT;
  }
  assert.ok(aiMonthlyTokenCap() > 0, 'default cap is documented and positive');

  console.log('ai-copilot-rbac.spec: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
