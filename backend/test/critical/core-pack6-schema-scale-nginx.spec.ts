import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { startGuardedInterval } from '../../src/common/utils/interval-guard.util';
import {
  encryptPackageGcm,
  decryptPackageGcmAsync,
  encryptPackageGcmAsync,
} from '../../src/core/tenant-transfer/transfer-package-codec';

const root = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

async function main(): Promise<void> {
  // INV-CORE6-DOCUMENT-SEQUENCE-ATOMIC
  const seq = read('backend/src/common/utils/daily-sequence.util.ts');
  assert.ok(seq.includes('INSERT INTO tenant_document_sequences'));
  assert.ok(seq.includes('ON CONFLICT (tenant_id, scope_key)'));
  assert.ok(seq.includes('[0-9]+'), 'suffix scan past 9999');
  assert.ok(!seq.includes('[0-9]{1,4}'), 'no 4-digit cap');
  assert.ok(seq.includes('nextTenantSequence'));
  for (const f of [
    'backend/src/modules/purchases/services/purchase-rfqs.service.ts',
    'backend/src/modules/inventory/services/warehouse-packages.service.ts',
    'backend/src/modules/inventory/services/quality-assurance.service.ts',
    'backend/src/modules/sales/services/commercial-subscription.service.ts',
    'backend/src/modules/hr/services/recruitment-ats.service.ts',
  ]) {
    const src = read(f);
    assert.ok(src.includes('nextTenantSequence'), `${f} uses atomic sequence`);
    assert.ok(!/const seq = Number\(countRes/.test(src), `${f} has no COUNT+1 numbering`);
  }

  // Migration 0371: counter, immutability trigger, money scale, indexes.
  const mig = read('backend/src/database/migrations/2040000000371_core_pack6_sequences_immutability_scale.ts');
  assert.ok(mig.includes('CREATE TABLE IF NOT EXISTS tenant_document_sequences'));
  assert.ok(mig.includes('zs_block_history_delete'));
  assert.ok(mig.includes('app.allow_demo_wipe'));
  assert.ok(mig.includes('BEFORE DELETE'));
  assert.ok(mig.includes('numeric_scale = 2') && mig.includes('NUMERIC(${precision}, 3)'));
  const wipe = read('backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts');
  assert.ok(wipe.includes("SET LOCAL app.allow_demo_wipe = 'on'"), 'wipe bypass explicit');
  for (const f of [
    'backend/test/e2e/van-sales-field-flow.e2e.ts',
    'backend/test/e2e/van-field-returns.e2e.ts',
    'backend/test/e2e/fleet-vehicle-reassignment.e2e.ts',
    'backend/test/e2e/van-distribution-comprehensive.e2e.ts',
    'backend/test/e2e/van-sales-rogue-rep-and-multi-rep.e2e.ts',
  ]) {
    assert.ok(
      read(f).includes("SET LOCAL app.allow_demo_wipe = 'on'"),
      `${f} disposable-tenant cleanup uses explicit wipe bypass`,
    );
  }
  const quot = read('backend/src/modules/sales/services/quotations.service.ts');
  assert.ok(quot.includes('INV-CORE6-DOCUMENT-STATE-DELETE'));

  // INV-CORE6-SCALE-EVENT-LOOP
  const safeFetch = read('backend/src/common/utils/safe-fetch.util.ts');
  assert.ok(safeFetch.includes('AbortSignal.timeout') && safeFetch.includes('AbortSignal.any'));
  for (const f of [
    'backend/src/modules/storefront/storefront-payment-session.service.ts',
    'backend/src/modules/tenant-subscription/gateways/paymob.gateway.ts',
    'backend/src/modules/tax-integration/services/eta-submission/eta-submission.service.ts',
    'backend/src/modules/bosta/bosta.service.ts',
  ]) {
    assert.ok(read(f).includes('safeFetch('), `${f} timeout fetch`);
  }
  const main = read('backend/src/main.ts');
  assert.ok(main.includes('keepAliveTimeout = 65_000') && main.includes('headersTimeout = 66_000'));
  const pool = read('backend/src/database/database.module.ts');
  assert.ok(pool.includes('lock_timeout=5000') && pool.includes('query_timeout: 20000'));

  // Guarded interval: no overlap, stop works.
  let runs = 0;
  const guarded = startGuardedInterval(
    async () => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 30));
    },
    10,
    { jitterMs: 0 },
  );
  await new Promise((r) => setTimeout(r, 90));
  guarded.stop();
  assert.ok(runs >= 1 && runs <= 4, `no overlap stacking, runs=${runs}`);

  // Async pbkdf2 round-trip + sync/async interop.
  const plain = Buffer.from('core-pack6-bundle-proof');
  const encAsync = await encryptPackageGcmAsync(plain, 'correct horse battery staple');
  assert.deepEqual(await decryptPackageGcmAsync(encAsync, 'correct horse battery staple'), plain);
  const encSync = encryptPackageGcm(plain, 'correct horse battery staple');
  assert.deepEqual(await decryptPackageGcmAsync(encSync, 'correct horse battery staple'), plain);

  // INV-CORE6-NGINX-SECURITY-HEADERS + SAFE-RELOAD
  const snippet = read('deploy/nginx/security-headers.conf');
  for (const needle of [
    'Strict-Transport-Security',
    'cdn.jsdelivr.net',
    'wasm-unsafe-eval',
    'blob:',
    'X-Frame-Options',
    'X-Content-Type-Options',
    'Referrer-Policy',
  ]) {
    assert.ok(snippet.includes(needle), `snippet ${needle}`);
  }
  assert.equal(read('frontend/security-headers.conf'), snippet, 'frontend snippet identical');
  for (const f of [
    'deploy/nginx/oracle-site.conf',
    'deploy/nginx/zsystemai-subdomains.conf',
    'deploy/nginx/gateway.conf',
    'frontend/nginx.conf',
  ]) {
    const conf = read(f);
    assert.ok(conf.includes('zs-security-headers.conf'), `${f} includes snippet`);
    assert.ok(conf.includes('well-known'), `${f} dotfiles denied`);
  }
  assert.ok(read('deploy/nginx/zsystemai-subdomains.conf').includes('X-Forwarded-Host'));
  const deployWorkflowOnly = read('.github/workflows/deploy-oracle.yml');
  const deploy =
    deployWorkflowOnly + read('scripts/deploy/oracle-remote.sh') + read('scripts/deploy/ensure-db-roles.sh');
  assert.ok(deploy.includes('INV-CORE6-NGINX-SAFE-RELOAD'));
  assert.ok(deploy.includes('ZS_APPLY_NGINX:-0'), 'nginx apply stays explicitly gated');
  assert.ok(
    deploy.includes("ZS_APPLY_NGINX: ${{ vars.ZS_APPLY_NGINX || '0' }}"),
    'nginx gate comes from the repo variable via step env, default off until the deliberate nginx batch',
  );
  assert.ok(
    deploy.includes(
      '"DEPLOY_SHA=$DEPLOY_SHA ZS_APPLY_NGINX=$ZS_APPLY_NGINX ZS_DEPLOY_FAST_PATH=$ZS_DEPLOY_FAST_PATH ZS_MIGRATE_FROM_JS=$ZS_MIGRATE_FROM_JS bash -s"',
    ),
    'nginx gate reaches the remote script as a plain shell variable',
  );
  // Deploy #616: GitHub compiles any string containing a ${{ }} expression
  // into ONE expression capped at 21000 characters. The migrate step's run
  // script grew past that (20217 -> 32110 chars in 52d4c2d) while still
  // holding an inline vars expression, so GitHub refused the whole
  // workflow file: the run was named after the file and had zero jobs,
  // even though YAML parsing and actionlint both passed. Expressions
  // belong in env:; any run block still holding one stays far under the
  // cap (compiled form is longer than the raw text, hence 15000).
  {
    const lines = deployWorkflowOnly.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(\s*)run: \|\s*$/.exec(lines[i]);
      if (!m) continue;
      const indent = m[1].length;
      const block: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const line = lines[j];
        if (line.trim() !== '' && line.length - line.trimStart().length <= indent) break;
        block.push(line);
      }
      const script = block.join('\n');
      if (script.includes('${{')) {
        assert.ok(
          script.length < 15000,
          `run block at line ${i + 1} holds an inline expression and is ${script.length} chars; ` +
            'move the expression to env: before GitHub refuses the workflow file (21000 cap)',
        );
      }
    }
  }
  assert.ok(
    deploy.includes('require-db-roles'),
    'DB-role proof is fail-closed only after roles are provisioned on the server',
  );
  // Deploy #615: enforcement gates on the verified server state, not on
  // a flag file alone - a premature flag must not freeze deploys, env
  // naming zs_app + migrator must prove both credentials connect as
  // non-superuser/no-bypass roles (self-healed from env when they do
  // not), and only deploy itself writes the verified marker.
  for (const needle of [
    'ROLES_CONFIGURED',
    'REQUIRE_VERIFIED',
    'verify_db_credential',
    'apply_db_roles_from_env',
    'sync_role_password',
    'auto-provisioning zs_app + zs_migrator via the admin connection',
    'Recorded verified DB-role enforcement marker',
    'print_redacted_tail40',
    'nginx config already matches repo',
  ]) {
    assert.ok(deploy.includes(needle), `deploy role/nginx gating ${needle}`);
  }
  assert.ok(
    !deploy.includes("if: ${{ vars.ZS_APPLY_NGINX == '1' }}"),
    'public CSP/HSTS proof runs on every deploy; only nginx apply is gated',
  );
  assert.ok(
    !deploy.includes('migration:list > "$PRE_MIGRATIONS_FILE" 2>/dev/null'),
    'migration:list stderr is surfaced, never swallowed (Deploy #615 named no cause)',
  );
  assert.ok(deploy.includes('nginx apply verified'), 'post-reload health proof with rollback');
  assert.ok(deploy.includes('zsystemai-subdomains.prev'), 'previous config kept');
  assert.ok(deploy.includes('max-memory-restart 3G'));
  assert.ok(read('backend/Dockerfile').includes('USER node'));

  // INV-CORE6-ENV-SECRETS + DB-LEAST-PRIVILEGE
  const env = read('backend/src/config/env.schema.ts');
  assert.ok(env.includes('INV-CORE6-ENV-SECRETS') && env.includes('at least 32 characters'));
  assert.ok(
    read('backend/src/modules/storefront/storefront-public.controller.ts').includes(
      "removeHeader('Access-Control-Allow-Credentials')",
    ),
  );
  assert.ok(read('backend/src/core/owner-alerts/services/owner-alert-webhook.service.ts').includes('seenUpdateIds'));
  assert.ok(read('deploy/scripts/zsystems-backup.sh').includes('umask 077'));
  assert.ok(
    !read('deploy/scripts/zsystems-backup.sh').includes('curl -s -m 15 -X POST "https://api.telegram.org/bot${'),
  );
  assert.ok(!existsSync(join(root, 'hostinger-api-entry.cjs')), 'hostinger entry deleted');
  const roles = read('deploy/scripts/db-roles.sql');
  for (const role of ['zs_app', 'zs_migrator', 'zs_backup']) assert.ok(roles.includes(role), role);
  assert.ok(roles.includes('NOSUPERUSER NOBYPASSRLS'));
  assert.ok(read('deploy/scripts/postgresql-enterprise-scale-tuning.sql').includes("shared_buffers = '2GB'"));

  // Red line: background knockout untouched (present; diff checked in preflight).
  assert.ok(existsSync(join(root, 'frontend/src/shared/utils/background-knockout.ts')));

  console.log('core-pack6 schema/scale/nginx regressions passed');
}

void main();
