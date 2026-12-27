import { sql, type Kysely } from 'kysely';

/**
 * 0391 — backfill bank treasury rows for electronic van field
 * collections (Emad nightly alert 2026-12-27).
 *
 * Electronic field collections debited bank GL in
 * postVanFieldCollection but wrote no treasury_transactions row, so
 * the bank subledger sat below the GL by the collected amount and
 * the nightly treasury-vs-GL guard flagged drift. The posting now
 * writes the row (request_key keyed on the payment); this migration
 * inserts the missing rows for journals already posted — the
 * posted journals themselves are never touched. Idempotent: the
 * request_key guard makes a re-run a no-op, and cash collections
 * (custody leg on the receivable account) are excluded because
 * only the bank leg (settings bank account, else code 1120) is
 * matched. Reversals backfill their compensating negative row.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    INSERT INTO treasury_transactions (
      tenant_id, account_id, txn_type, amount, note,
      reference_type, reference_id, request_key,
      branch_id, location_id, created_by,
      payment_channel, chart_account_id, created_at
    )
    SELECT
      je.tenant_id,
      je.account_id,
      je.source_type,
      (l.debit - l.credit)::numeric,
      'تحصيل ميداني إلكتروني #' || je.source_id::text || ' (استكمال حركة خزنة بنكية)',
      je.source_type,
      je.source_id,
      (CASE WHEN je.source_type = 'van_field_collection_reversal'
        THEN 'van-field-collection-reversal:'
        ELSE 'van-field-collection:' END) || je.source_id::text,
      je.branch_id,
      je.location_id,
      je.created_by,
      'bank',
      l.account_id,
      COALESCE(je.posted_at, je.entry_date, NOW())
    FROM journal_entries je
    JOIN journal_entry_lines l
      ON l.journal_entry_id = je.id
     AND l.tenant_id = je.tenant_id
     AND COALESCE(l.partner_type, 'none') = 'none'
    JOIN accounting_accounts a
      ON a.id = l.account_id
     AND a.tenant_id = je.tenant_id
    LEFT JOIN accounting_settings s
      ON s.tenant_id = je.tenant_id
     AND s.id = 1
    WHERE je.source_type IN ('van_field_collection', 'van_field_collection_reversal')
      AND je.status = 'posted'
      AND (l.debit - l.credit) <> 0
      AND (a.id = s.bank_account_id OR (s.bank_account_id IS NULL AND a.code = '1120'))
      AND NOT EXISTS (
        SELECT 1 FROM treasury_transactions tt
        WHERE tt.tenant_id = je.tenant_id
          AND tt.request_key = (CASE WHEN je.source_type = 'van_field_collection_reversal'
            THEN 'van-field-collection-reversal:'
            ELSE 'van-field-collection:' END) || je.source_id::text
      )
  `.execute(db);
}
