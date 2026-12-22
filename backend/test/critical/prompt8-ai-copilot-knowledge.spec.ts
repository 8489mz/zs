/*
 * Prompt 8 [X17/X18] AI: simulate-bot behind canManageSettings with a
 * real tenant token-quota deduction; knowledge search caps loaded
 * chunks and ties source retrieval to user permission.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import {
  AiKnowledgeService,
  AI_KNOWLEDGE_MAX_LOADED_CHUNKS,
  canReadKnowledgeSource,
} from '../../src/modules/ai-copilot/services/ai-knowledge.service';
import { AiCopilotSalesBot } from '../../src/modules/ai-copilot/ai-copilot/ai-copilot-sales-bot';
import { aiTokenUsageKey } from '../../src/modules/ai-copilot/ai-copilot-access';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const auth = (permissions: string[]) =>
  ({
    tenantId: 't1',
    accountId: 'a1',
    role: 'cashier',
    userId: 2,
    username: 'u',
    permissions,
  }) as unknown as AuthContext;

async function main(): Promise<void> {
  // X17 route permission.
  const controller = read('../../src/modules/ai-copilot/ai-copilot.controller.ts');
  const simulate = controller.slice(controller.indexOf("@Post('simulate-bot')"));
  assert.ok(simulate.includes("@RequirePermissions('canManageSettings')"), 'X17 simulate-bot permission');
  assert.ok(!simulate.includes('@AllowAuthenticated()'), 'X17 no longer any-authenticated');

  // X18 permission tie unit checks.
  assert.equal(canReadKnowledgeSource(auth(['sales']), 'catalog_auto', undefined), true);
  assert.equal(canReadKnowledgeSource(auth([]), 'catalog_auto', undefined), false);
  assert.equal(canReadKnowledgeSource(auth(['sales']), 'document', { requiredPermission: 'accounting' }), false);
  assert.equal(canReadKnowledgeSource(auth(['accounting']), 'document', { requiredPermission: 'accounting' }), true);
  assert.equal(canReadKnowledgeSource(auth([]), 'document', undefined), true, 'shared docs stay readable');
  assert.ok(AI_KNOWLEDGE_MAX_LOADED_CHUNKS > 0 && AI_KNOWLEDGE_MAX_LOADED_CHUNKS <= 1000, 'X18 chunk cap bounded');

  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY, business_name text, slug text, custom_domain text);
      CREATE TABLE settings (tenant_id text, account_id text, key text, value text, PRIMARY KEY (tenant_id, key));
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, retail_price numeric, stock_qty numeric, color text, size text, is_active boolean DEFAULT true);
      CREATE TABLE ai_knowledge_sources (id bigserial PRIMARY KEY, tenant_id text, title text, source_type text, content_hash text, raw_text text, file_url text, file_size integer DEFAULT 0, status text, chunk_count integer DEFAULT 0, token_count integer DEFAULT 0, metadata jsonb, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE ai_knowledge_chunks (id bigserial PRIMARY KEY, tenant_id text, source_id bigint, chunk_index integer, content text, embedding jsonb, token_count integer DEFAULT 0, metadata jsonb, created_at timestamptz DEFAULT NOW());
      INSERT INTO tenants VALUES ('t1','Shop','shop',NULL);
      INSERT INTO products (id,tenant_id,name,retail_price,stock_qty) VALUES (1,'t1','Tea',50,10);
      INSERT INTO ai_knowledge_sources (id,tenant_id,title,source_type,status,metadata) VALUES
        (1,'t1','Catalog','catalog_auto','ready','{}'),
        (2,'t1','Finance policy','document','ready','{"requiredPermission":"accounting"}'),
        (3,'t1','Shared policy','document','ready','{}');
      INSERT INTO ai_knowledge_chunks (tenant_id,source_id,chunk_index,content,embedding,metadata) VALUES
        ('t1',1,0,'tea catalog price policy','[]','{}'),
        ('t1',2,0,'tea finance policy secret','[]','{}'),
        ('t1',3,0,'tea shared policy','[]','{}');
    `);

    // X18 search: permission-filtered results.
    const knowledge = new AiKnowledgeService(db);
    const salesResults = await knowledge.searchKnowledge('tea policy', auth(['sales']));
    assert.ok(
      salesResults.some((row) => row.sourceId === 1),
      'catalog visible to sales',
    );
    assert.ok(!salesResults.some((row) => row.sourceId === 2), 'accounting source hidden from sales');
    assert.ok(
      salesResults.some((row) => row.sourceId === 3),
      'shared source visible',
    );
    const noPermResults = await knowledge.searchKnowledge('tea policy', auth([]));
    assert.ok(!noPermResults.some((row) => row.sourceId === 1), 'catalog hidden without catalog permission');
    const listed = await knowledge.listSources(auth(['sales']));
    assert.deepEqual(listed.map((row) => Number(row.id)).sort(), [1, 3]);

    // X17 quota: provider-backed bot reply charges the tenant counter.
    const bot = new AiCopilotSalesBot(db, { warn: () => undefined } as never, {
      getEffectiveAiConfig: async () => ({ provider: 'openai' as const, apiKey: 'sk-test', model: 'gpt-test' }),
      askOpenAiSalesBot: async () => 'provider reply',
    });
    const reply = await bot.generateSalesBotReply({ question: 'tea?', tenantId: 't1', accountId: 'a1' });
    assert.equal(reply.reply, 'provider reply');
    const usage = await sql<{ value: string }>`
      SELECT value FROM settings WHERE tenant_id = 't1' AND key = ${aiTokenUsageKey()}`.execute(db);
    assert.ok(Number(usage.rows[0]?.value || 0) >= 800, 'quota charged before provider call');
    console.log('prompt8-ai-copilot-knowledge.spec: ok');
  } finally {
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
