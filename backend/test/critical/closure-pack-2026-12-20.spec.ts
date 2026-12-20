/*
 * Evaluation closure pack 2026-12-20 — behavioural + census pins for the
 * 12-item closure (tenant-guard assert readiness, zs_app roles, nginx
 * headers, desktop keygen, OFFLINE truth, orphan census, PR governance,
 * pin-drift reversal, idempotency census, SSRF pinning / XSS ceiling /
 * PG rate limiter, DTO exclusions + Pack-5 behaviour, solo-admin audit).
 * Live Oracle activation (nginx reload, tenant-guard assert flip,
 * zs_app switch) is a separate sequential deploy step; this spec pins
 * the code-side readiness so the flip cannot silently rot.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TenantGuardKyselyPlugin, resolveTenantGuardMode } from '../../src/database/tenant-guard-kysely.plugin';
import { runWithoutTenantScope, runWithTenantScope } from '../../src/core/tenant/tenant-scope.storage';
import { SafeOutboundNetworkService } from '../../src/core/network/safe-outbound-network.service';
import { InMemoryRateLimitService } from '../../src/common/security/in-memory-rate-limit.service';
import { convertToBase, assertIntegerMultipliersForDiscrete } from '../../src/common/utils/packaging-units.util';
import { currencyMoneyDigits, roundMoney } from '../../src/modules/accounting/engines/money-minor-units.engine';
import { allocateInvoiceDiscount } from '../../src/modules/sales/engines/invoice-discount.engine';
import { resolveFxRate } from '../../src/modules/accounting/fx-rate-resolution';

const root = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

function tenantTableNode(withPredicate: boolean): never {
  return {
    kind: 'SelectQueryNode',
    from: {
      kind: 'FromNode',
      froms: [
        {
          kind: 'TableNode',
          table: { kind: 'TableIdentifierNode', identifier: { kind: 'IdentifierNode', name: 'sales' } },
        },
      ],
    },
    ...(withPredicate
      ? {
          where: {
            kind: 'WhereNode',
            where: { kind: 'IdentifierNode', name: 'tenant_id' },
          },
        }
      : {}),
  } as never;
}

async function main(): Promise<void> {
  // 1. tenant-guard: assert mode refuses an unscoped tenant-table query,
  // a tenant predicate passes, and a reasoned bypass passes.
  assert.equal(resolveTenantGuardMode('assert'), 'assert');
  assert.equal(resolveTenantGuardMode('garbage'), 'warn');
  const assertPlugin = new TenantGuardKyselyPlugin('assert');
  assert.throws(
    () =>
      runWithTenantScope({ tenantId: 't1' }, () =>
        assertPlugin.transformQuery({ node: tenantTableNode(false) } as never),
      ),
    /without a tenant_id predicate/,
  );
  runWithTenantScope({ tenantId: 't1' }, () => assertPlugin.transformQuery({ node: tenantTableNode(true) } as never));
  runWithoutTenantScope('closure-spec platform sweep', () =>
    assertPlugin.transformQuery({ node: tenantTableNode(false) } as never),
  );
  const warnPlugin = new TenantGuardKyselyPlugin('warn');
  runWithTenantScope({ tenantId: 't1' }, () => warnPlugin.transformQuery({ node: tenantTableNode(false) } as never));

  // Sequences: document numbering is the atomic tenant counter, never
  // COUNT+1 (migration 0371 + daily-sequence util).
  assert.ok(read('backend/src/common/utils/daily-sequence.util.ts').includes('tenant_document_sequences'));

  // 2. zs_app least-privilege roles script: non-superuser, no bypass,
  // DML-only for the app role, switches nothing by itself.
  const roles = read('deploy/scripts/db-roles.sql');
  for (const needle of ['zs_app', 'zs_migrator', 'zs_backup', 'NOSUPERUSER', 'NOBYPASSRLS']) {
    assert.ok(roles.includes(needle), `db-roles.sql must mention ${needle}`);
  }
  assert.ok(!/GRANT ALL ON ALL TABLES IN SCHEMA public TO zs_app/.test(roles), 'zs_app must not get ALL');
  assert.ok(roles.includes('SELECT, INSERT, UPDATE, DELETE ON ALL TABLES'), 'zs_app is DML-only');

  // 3. nginx security headers keep background removal working.
  const headers = read('deploy/nginx/security-headers.conf');
  for (const needle of ['Strict-Transport-Security', 'cdn.jsdelivr.net', 'blob:', 'wasm-unsafe-eval']) {
    assert.ok(headers.includes(needle), `security-headers.conf must allow ${needle}`);
  }

  // 4. Desktop keygen: refuses a private key inside the repo, writes the
  // private key only outside it and only the public key into the repo
  // file (exercised against a temp public-key target).
  const keygen = read('tools/activation-studio/keygen.mjs');
  assert.ok(keygen.includes('Refusing to write the private key inside the repository'));
  assert.ok(read('.gitignore').includes('*.pem') && read('.gitignore').includes('*.key'));
  const tmp = mkdtempSync(join(tmpdir(), 'zs-keygen-'));
  try {
    const script = `
      import { generateActivationKeypair } from ${JSON.stringify(join(root, 'tools/activation-studio/keygen.mjs'))};
      const r = generateActivationKeypair({
        privateOut: ${JSON.stringify(join(tmp, 'activation-private.pem'))},
        publicKeyFile: ${JSON.stringify(join(tmp, 'activation-public-key.ts'))},
      });
      console.log(r.privatePath);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.ok(readFileSync(join(tmp, 'activation-private.pem'), 'utf8').includes('PRIVATE KEY'));
    const publicFile = readFileSync(join(tmp, 'activation-public-key.ts'), 'utf8');
    assert.ok(publicFile.includes('BEGIN PUBLIC KEY'));
    assert.ok(!publicFile.includes('PRIVATE KEY'), 'public file must never carry the private key');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 5. OFFLINE.md states the architectural truth, no roadmap matrix.
  const offline = read('OFFLINE.md');
  assert.ok(offline.includes('SELF_CONTAINED') && offline.includes('every enabled module works offline'));
  assert.ok(offline.includes('CLOUD_SAAS') && offline.includes('POS') && offline.includes('Van rep'));
  assert.ok(!offline.includes('Capability Matrix'), 'misleading roadmap matrix must stay removed');

  // 6. Orphan-spec census (shrink-only): backend specs not wired into
  // critical/infra CI lists. Wiring all of them at once would import
  // known-stale suites into CI; the ceiling may only move down.
  const critical = new Set((JSON.parse(read('backend/scripts/critical-specs.json')) as { specs: string[] }).specs);
  const infra = new Set((JSON.parse(read('backend/scripts/infra-specs.json')) as { specs: string[] }).specs);
  const allSpecs: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(join(root, 'backend', dir), { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), `${rel}/`);
      else if (entry.name.endsWith('.spec.ts')) allSpecs.push(rel);
    }
  };
  walk('test', 'test/');
  walk('src', 'src/');
  const orphans = allSpecs.filter((s) => !critical.has(s) && !infra.has(s));
  assert.ok(orphans.length <= 368, `orphan specs must only shrink (got ${orphans.length})`);
  assert.ok(critical.has('test/critical/closure-pack-2026-12-20.spec.ts'), 'this spec must be wired into CI');

  // 7. PR governance is documented.
  const contributing = read('CONTRIBUTING.md');
  assert.ok(contributing.includes('pull') && contributing.includes('Branch protection'));

  // 8. Pin-drift reversal ceilings.
  const beBaseline = JSON.parse(read('backend/scripts/baselines/file-size.json')) as {
    entries: Record<string, number>;
  };
  const feBaseline = JSON.parse(read('frontend/scripts/baselines/file-size.json')) as {
    entries: Record<string, number>;
  };
  const giant = Object.keys(beBaseline.entries).length + Object.keys(feBaseline.entries).length;
  assert.ok(giant <= 32, `giant-file baseline must stay <= 32 (got ${giant})`);

  // 9. Idempotency census over money/van controllers: every mutating
  // controller either carries the interceptor or is a documented
  // exception with a service-level key / state guard / non-money scope.
  const exceptions: Record<string, string> = {
    'src/modules/delivery-reps/driver-portal.controller.ts':
      'settle carries a service-level idempotency key; login/change-pin are auth, not money',
    'src/modules/delivery-reps/van-sales.controller.ts':
      'field sale/collection/return/requisition dedupe on stable clientTxId; settle takes the header key in the slice',
    'src/modules/sales/controllers/delivery-aggregators.controller.ts': 'aggregator config CRUD, no money posting',
    'src/modules/sales/controllers/kds.controller.ts': 'kitchen display state transitions, state-guarded',
    'src/modules/sales/controllers/kitchen-printers.controller.ts': 'printer config CRUD, no money posting',
    'src/modules/sales/controllers/price-lists.controller.ts': 'price-list config CRUD, no money posting',
    'src/modules/sales/controllers/restaurant-advanced-fnb.controller.ts':
      'table/order state transitions, state-guarded',
    'src/modules/sales/controllers/restaurant-food-waste.controller.ts': 'waste records, no treasury posting',
    'src/modules/sales/controllers/table-reservations.controller.ts': 'reservation state, no money posting',
    'src/modules/sales/controllers/table-service-calls.controller.ts': 'service-call state, no money posting',
    'src/modules/treasury/treasury.controller.ts':
      'mandatory body requestKey with unique (tenant, request_key) dedupe; cancel is marker-guarded',
    'src/modules/purchases/controllers/purchase-rfqs.controller.ts': 'RFQ documents, no money posting',
    'src/modules/inventory/controllers/quality-assurance.controller.ts': 'QA records, no money posting',
    'src/modules/inventory/controllers/reordering-rules.controller.ts': 'reorder-rule config CRUD',
    'src/modules/inventory/controllers/warehouse-bins.controller.ts': 'bin config CRUD',
    'src/modules/inventory/controllers/warehouse-packages.controller.ts': 'package records, sequence-numbered',
  };
  const moneyModules = [
    'delivery-reps',
    'sales',
    'returns',
    'treasury',
    'cash-drawer',
    'purchases',
    'accounting',
    'inventory',
    'services',
  ];
  const uncovered: string[] = [];
  for (const mod of moneyModules) {
    const base = join(root, 'backend', 'src', 'modules', mod);
    const stack = [base];
    while (stack.length) {
      const dir = stack.pop() as string;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.name.endsWith('.controller.ts')) {
          const src = readFileSync(full, 'utf8');
          if (/@(Post|Put|Patch|Delete)\b/.test(src) && !src.includes('IdempotencyInterceptor')) {
            uncovered.push(
              full
                .slice(join(root, 'backend').length + 1)
                .split('\\')
                .join('/'),
            );
          }
        }
      }
    }
  }
  assert.deepEqual(
    uncovered.sort(),
    Object.keys(exceptions).sort(),
    'a new mutating money/van controller needs the interceptor or a documented exception here',
  );

  // 10a. SSRF DNS pinning: the connection uses only the validated
  // address while the Host header keeps the real hostname.
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`host=${req.headers.host}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    let lookups = 0;
    const svc = new SafeOutboundNetworkService(async () => {
      lookups += 1;
      return [{ address: '127.0.0.1', family: 4 }];
    });
    const res = await svc.fetchSafeOutbound(
      `http://pinned.local:${address.port}/probe`,
      { method: 'GET' },
      { allowLan: true },
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), `host=pinned.local:${address.port}`);
    assert.ok(lookups >= 1, 'pinned fetch must resolve through the validated lookup');
    await assert.rejects(() => svc.assertSafeOutboundHost('169.254.169.254', { allowLan: true }), /metadata/);
  } finally {
    server.close();
  }

  // 10b. XSS ceiling after the maritime migration.
  const xss = read('frontend/src/shared/utils/frontend-xss-sinks.spec.ts');
  const ceiling = Number(xss.match(/ALLOWLIST_CEILING = (\d+)/)?.[1]);
  assert.ok(ceiling <= 26, `XSS sink ceiling must stay <= 26 (got ${ceiling})`);

  // 10c. Rate limiter is PostgreSQL-backed and fail-closed in production
  // without a persistent store (no restart reset for login/PIN locks).
  const limiter = new InMemoryRateLimitService(undefined, {
    get: (key: string) => (key === 'NODE_ENV' ? 'production' : undefined),
  } as never);
  await assert.rejects(() => limiter.hit('auth:login:ip:203.0.113.9', 10, 600), /Persistent rate limit store/);
  assert.ok(existsSync(join(root, 'backend/src/database/migrations/20260601000300_auth_rate_limits_table.ts')));

  // 11a. DTO pins: zero convertible sites; the 15 exclusions are each
  // documented with file, line and reason in the census script.
  const dto = read('backend/scripts/dto-coverage-check.mjs');
  assert.ok(dto.includes('const PINNED_COUNT = 15;'));
  assert.equal((dto.match(/reason:/g) || []).length >= 15, true);

  // 11b. Pack-5 behaviour: 3dp KWD money, discount+tax redistribution,
  // UOM conversion for sale/purchase quantities, FX resolver rules.
  assert.equal(currencyMoneyDigits('KWD'), 3);
  assert.equal(currencyMoneyDigits('EGP'), 2);
  assert.equal(roundMoney(1.2345, 3), 1.235);
  const allocated = allocateInvoiceDiscount({
    lines: [
      { lineTotal: 60, qty: 1 },
      { lineTotal: 40, qty: 1 },
    ],
    invoiceDiscount: 10,
    invoiceTax: 12.6,
    pricesIncludeTax: false,
    digits: 2,
  });
  const allocatedDiscount = allocated.reduce((sum, line) => sum + line.allocatedDiscount, 0);
  assert.ok(Math.abs(allocatedDiscount - 10) < 0.001, `discount shares must sum to 10 (got ${allocatedDiscount})`);
  assert.equal(convertToBase(2, { name: 'carton', multiplier: 12, isWeight: false }), 24);
  assert.equal(convertToBase(1.5, { name: 'sack', multiplier: 2.5, isWeight: true }), 3.75);
  assert.throws(() => convertToBase(0.3333, { name: 'carton', multiplier: 12, isWeight: false }));
  assert.throws(() => assertIntegerMultipliersForDiscrete('piece', [{ name: 'carton', multiplier: 12.5 }]));
  const fakeDb = {
    selectFrom(table: string) {
      const chain = {
        select: () => chain,
        where: () => chain,
        executeTakeFirst: async () => (table === 'settings' ? { value: '"EGP"' } : { exchange_rate: 48.5 }),
        execute: async () => [{ currency_code: 'EGP', exchange_rate: 1 }],
      };
      return chain;
    },
  } as never;
  assert.equal(await resolveFxRate(fakeDb, 't1', 'EGP'), 1);
  assert.equal(await resolveFxRate(fakeDb, 't1', 'USD', { suppliedRate: 50 }), 50);
  assert.equal(await resolveFxRate(fakeDb, 't1', 'USD'), 48.5);
  await assert.rejects(() => resolveFxRate(fakeDb, 't1', 'USD', { suppliedRate: -1 }));
  await assert.rejects(() => resolveFxRate(fakeDb, 't1', 'USD', { suppliedRate: 50, asOf: new Date() }));

  // 11c. Perf baseline script exists and covers the bundle budget.
  const perf = read('scripts/perf-baseline.mjs');
  assert.ok(perf.includes('qa:perf:dist') || perf.includes('perf-budget'));
  assert.ok(perf.includes('/api/health/ready'));

  // 12. Solo-admin: the standing owner decision (second-admin cancelled,
  // cashier/admin never blocked) is pinned as-is; the override stays
  // logged. Restricting it to exactly-one-admin would reintroduce the
  // cancelled second-admin requirement, so it is NOT changed here.
  const approval = read('backend/src/common/utils/manager-approval.ts');
  assert.ok(approval.includes('no second-manager approval is ever required'));

  // eta-signer: stale exe is flagged, source requires pairing token.
  assert.ok(read('tools/zs-eta-signer/README.md').includes('REBUILD REQUIRED BEFORE SHIPPING'));
  assert.ok(read('tools/zs-eta-signer/Program.cs').includes('ZS_ETA_PAIRING_TOKEN'));

  console.log('closure-pack-2026-12-20 checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
