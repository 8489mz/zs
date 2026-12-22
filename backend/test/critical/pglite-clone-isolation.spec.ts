import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { freshPGlite } from '../helpers/pglite-clone';

/*
 * G2 contamination probe: freshPGlite() clones one shared empty
 * template dump per process. This spec proves the clones are fully
 * isolated — a table + row written in clone A must be absent from
 * clone B, and a later clone C must not see either clone's writes
 * (the shared template itself is never polluted). Concurrent first
 * calls are exercised too: they must share the one template build
 * and still return independent clusters.
 */

async function tableExists(pg: Awaited<ReturnType<typeof freshPGlite>>, name: string): Promise<boolean> {
  const res = await pg.query<{ exists: boolean }>(
    "select exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = $1) as exists",
    [name],
  );
  return res.rows[0]?.exists === true;
}

async function main(): Promise<void> {
  const [a, b] = await Promise.all([freshPGlite(), freshPGlite()]);
  try {
    await a.exec('create table clone_probe_a (id int primary key, note text)');
    await a.query('insert into clone_probe_a (id, note) values ($1, $2)', [1, 'only-in-a']);

    assert.equal(await tableExists(a, 'clone_probe_a'), true, 'clone A must see its own table');
    assert.equal(await tableExists(b, 'clone_probe_a'), false, 'clone B must NOT see clone A table');

    await b.exec('create table clone_probe_b (id int primary key)');
    assert.equal(await tableExists(a, 'clone_probe_b'), false, 'clone A must NOT see clone B table');

    const rows = await a.query<{ note: string }>('select note from clone_probe_a where id = 1');
    assert.equal(rows.rows[0]?.note, 'only-in-a');
  } finally {
    await a.close().catch(() => undefined);
    await b.close().catch(() => undefined);
  }

  const c = await freshPGlite();
  try {
    assert.equal(await tableExists(c, 'clone_probe_a'), false, 'later clone C must start from the clean template');
    assert.equal(await tableExists(c, 'clone_probe_b'), false, 'later clone C must start from the clean template');
  } finally {
    await c.close().catch(() => undefined);
  }

  // Wiring: this spec sits in both critical lists, identical order,
  // immediately before the tail spec.
  const specs = JSON.parse(fs.readFileSync(path.join(__dirname, '../../scripts/critical-specs.json'), 'utf8'))
    .specs as string[];
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
  const chain = String(pkg.scripts['test:critical:serial'])
    .split(' ')
    .filter((t: string) => t.endsWith('.spec.ts'));
  assert.deepEqual(chain, specs);
  const idx = specs.indexOf('test/critical/pglite-clone-isolation.spec.ts');
  assert.ok(idx >= 0, 'pglite-clone-isolation.spec.ts must be wired into critical-specs.json');
  assert.equal(specs[specs.length - 1], 'test/critical/liquidation-prompt2-money-tax-tracked.spec.ts');

  // An unclosed clone must not hang the process: the helper watchdog
  // auto-closes it at idle (logged to stderr). If this regresses, the
  // spec hangs until the runner watchdog instead of exiting.
  const unclosed = await freshPGlite();
  await unclosed.query('select 1');

  console.log('pglite clone isolation tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
