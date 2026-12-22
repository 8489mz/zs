/*
Closure batch 2 [A2]: ETA claim_owner_token. One UUID per attempt,
atomic UPDATE...WHERE status IN ('pending','failed')...RETURNING,
only the token owner finalizes/restores, submitted/accepted/
valid/in_progress/manual_review are never resent, and a stale
claim parks in manual_review (never auto-reclaimed) until ETA
status verification or explicit manual release.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { EtaSubmissionService } from '../../src/modules/tax-integration/services/eta-submission/eta-submission.service';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const realFetch = globalThis.fetch;
  let payload: unknown = null;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return { ok: true, statusText: 'OK', json: async () => payload };
  }) as unknown as typeof fetch;
  const rowOf = async (id: number) =>
    (
      await pg.query<{
        eta_status: string;
        eta_uuid: string | null;
        eta_claim_owner_token: string | null;
        eta_claimed_at: string | null;
      }>(`SELECT eta_status, eta_uuid, eta_claim_owner_token, eta_claimed_at FROM sales WHERE id=$1`, [id])
    ).rows[0];
  let tokenDuringSerialize: string | null = null;
  let hijackToken = false;
  const svc = new EtaSubmissionService(
    db as never,
    { getAccessToken: async () => 'token-1' } as never,
    {
      serializeSaleToEtaFormat: async (_tenant: string, id: number) => {
        const row = await rowOf(id);
        assert.equal(row.eta_status, 'submitting', 'claim stamped before serialize/send');
        tokenDuringSerialize = row.eta_claim_owner_token;
        if (hijackToken) {
          await pg.query(`UPDATE sales SET eta_claim_owner_token='11111111-1111-4111-8111-111111111111' WHERE id=$1`, [
            id,
          ]);
        }
        return {};
      },
    } as never,
    {
      getSettings: async () => ({ client_id: 'cid', client_secret: 'sec', is_active: true, environment: 'sandbox' }),
    } as never,
  );
  try {
    await pg.exec(`
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, eta_status text, eta_uuid text,
        eta_submission_id text, eta_claim_owner_token uuid, eta_claimed_at timestamptz,
        status text, cancelled_at timestamptz, updated_at timestamptz DEFAULT NOW());
      INSERT INTO sales (id,tenant_id,doc_no,eta_status,status) VALUES
        (7,'t1','INV-7','pending','posted'),
        (10,'t1','INV-10','submitted','posted'),
        (11,'t1','INV-11','accepted','posted'),
        (12,'t1','INV-12','valid','posted'),
        (13,'t1','INV-13','in_progress','posted'),
        (14,'t1','INV-14','manual_review','posted');
    `);
    // Final / manual_review statuses are never resent, pre-network.
    for (const id of [10, 11, 12, 13, 14]) {
      const before = fetchCalls;
      await assert.rejects(svc.submitInvoices('t1', [String(id)]), /بالفعل|مراجعة يدوية/);
      assert.equal(fetchCalls, before, `invoice ${id} never reaches ETA again`);
    }

    // Happy path: UUID token stamped, cleared on finalize.
    payload = {
      submissionId: 'SUB-1',
      acceptedDocuments: [{ internalId: 'INV-7', uuid: 'uuid-7' }],
      rejectedDocuments: [],
    };
    await svc.submitInvoices('t1', ['7']);
    assert.ok(tokenDuringSerialize && /^[0-9a-f-]{36}$/.test(tokenDuringSerialize), 'claim token is a UUID');
    assert.equal((await rowOf(7)).eta_status, 'submitted');
    assert.equal((await rowOf(7)).eta_claim_owner_token, null, 'token cleared on finalize');
    assert.equal((await rowOf(7)).eta_claimed_at, null);

    // Only the token owner finalizes: a hijacked token means the
    // accepted response cannot move the row.
    await pg.exec(`UPDATE sales SET eta_status='pending', eta_uuid=NULL WHERE id=7`);
    hijackToken = true;
    payload = {
      submissionId: 'SUB-2',
      acceptedDocuments: [{ internalId: 'INV-7', uuid: 'uuid-x' }],
      rejectedDocuments: [],
    };
    await svc.submitInvoices('t1', ['7']);
    hijackToken = false;
    assert.equal((await rowOf(7)).eta_status, 'submitting', 'non-owner cannot finalize');
    assert.equal((await rowOf(7)).eta_uuid, null);

    // Fresh claim refuses a second sender.
    await pg.exec(`UPDATE sales SET eta_claimed_at=NOW() WHERE id=7`);
    const beforeFresh = fetchCalls;
    await assert.rejects(svc.submitInvoices('t1', ['7']), /قيد الإرسال بالفعل/);
    assert.equal(fetchCalls, beforeFresh);

    // Stale claim parks in manual_review, persisted, no resend.
    await pg.exec(`UPDATE sales SET eta_claimed_at=NOW() - INTERVAL '20 minutes' WHERE id=7`);
    const beforeStale = fetchCalls;
    await assert.rejects(svc.submitInvoices('t1', ['7']), /مراجعة يدوية/);
    assert.equal(fetchCalls, beforeStale, 'stale claim never auto-resent');
    assert.equal((await rowOf(7)).eta_status, 'manual_review', 'stale claim parked, committed');
    await assert.rejects(svc.submitInvoices('t1', ['7']), /مراجعة يدوية/);

    // Explicit manual release is the exit; then submit works.
    const released = await svc.releaseManualReviewClaim('t1', 7);
    assert.equal(released.etaStatus, 'pending');
    assert.equal((await rowOf(7)).eta_claim_owner_token, null);
    payload = {
      submissionId: 'SUB-3',
      acceptedDocuments: [{ internalId: 'INV-7', uuid: 'uuid-7b' }],
      rejectedDocuments: [],
    };
    await svc.submitInvoices('t1', ['7']);
    assert.equal((await rowOf(7)).eta_status, 'submitted');

    // ETA status verification recovers manual_review rows that ETA
    // knows: invalid -> failed (resubmittable), valid stays final.
    await pg.exec(`
      INSERT INTO sales (id,tenant_id,doc_no,eta_status,eta_uuid,status) VALUES
        (20,'t1','INV-20','manual_review','uuid-20','posted'),
        (21,'t1','INV-21','manual_review','uuid-21','posted');
    `);
    payload = {
      documentSummary: [
        { uuid: 'uuid-20', status: 'invalid' },
        { uuid: 'uuid-21', status: 'valid' },
      ],
    };
    await svc.checkSubmissionStatus('t1', 'SUB-9');
    assert.equal((await rowOf(20)).eta_status, 'failed', 'verified invalid becomes resubmittable');
    assert.equal((await rowOf(21)).eta_status, 'valid');
    // A manual_review row ETA knows about cannot be hand-released.
    await pg.exec(`UPDATE sales SET eta_status='manual_review' WHERE id=21`);
    await assert.rejects(svc.releaseManualReviewClaim('t1', 21), /ليست في مراجعة يدوية/);
    console.log('closure-batch2-a2-eta-claim-token.spec: ok');
  } finally {
    globalThis.fetch = realFetch;
    await db.destroy();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
