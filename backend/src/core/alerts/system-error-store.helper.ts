import { Kysely, sql } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { runWithoutTenantScope } from '../tenant/tenant-scope.storage';
import {
  formatSystemErrorDigestHtml,
  formatSystemErrorTelegramHtml,
  type NormalizedErrorIncident,
  type SystemErrorSource,
} from './system-error-classifier.engine';
import type { TelegramAlertsService } from './telegram-alerts.service';

const MAX_AFFECTED_TENANTS_LIST = 50;
const ISSUE_RETENTION_DAYS = 90;
const RECEIPT_RETENTION_DAYS = 14;

export async function lookupTenantDisplayMeta(
  db: Kysely<Database>,
  tenantId: string,
): Promise<{ businessName: string; activityType: string | null }> {
  const row = await runWithoutTenantScope('system-error-telemetry:tenant-meta', () =>
    db
      .selectFrom('tenants')
      .select(['business_name', 'activity_type'])
      .where((eb) => eb.or([eb('id', '=', tenantId), eb('slug', '=', tenantId)]))
      .limit(1)
      .executeTakeFirst(),
  );
  return {
    businessName: row?.business_name ? String(row.business_name).trim() : tenantId,
    activityType: row?.activity_type ? String(row.activity_type).trim() : null,
  };
}

export async function claimDesktopReceiptEventId(
  db: Kysely<Database>,
  eventId: string,
  machineId: string,
): Promise<boolean> {
  return runWithoutTenantScope('system-error-telemetry:receipt', async () => {
    const res = await db
      .insertInto('system_error_receipts')
      .values({
        event_id: eventId,
        machine_id: machineId.slice(0, 80),
      })
      .onConflict((oc) => oc.column('event_id').doNothing())
      .returning('event_id')
      .execute();
    return res.length > 0;
  });
}

export async function upsertSystemErrorIssue(
  db: Kysely<Database>,
  incident: NormalizedErrorIncident,
  opts: {
    sendNow: boolean;
    notifiedOk: boolean;
    notifyError?: string | null;
    escalated: boolean;
    nowMs: number;
  },
): Promise<{ occurrenceCount: number; affectedTenantsCount: number }> {
  const tenantKey = incident.machineId || incident.tenantId || null;
  const nowDate = new Date(opts.nowMs);
  const contextJson = JSON.stringify({
    method: incident.method || null,
    route: incident.route || null,
    platform: incident.platform || null,
    runtimeMode: incident.runtimeMode || null,
    machineId: incident.machineId || null,
    topFrames: incident.topFrames,
    componentFrames: incident.componentFrames,
    dbInfo: incident.dbInfo || null,
    breadcrumbs: incident.breadcrumbs || null,
  });

  return runWithoutTenantScope('system-error-telemetry:upsert', async () => {
    const existing = await db
      .selectFrom('system_error_issues')
      .select(['id', 'occurrence_count', 'affected_tenants_json', 'suppressed_since_notify', 'status'])
      .where('fingerprint', '=', incident.fingerprint)
      .limit(1)
      .executeTakeFirst();

    if (!existing) {
      const tenantsList = tenantKey ? [tenantKey] : [];
      await db
        .insertInto('system_error_issues')
        .values({
          fingerprint: incident.fingerprint,
          source: incident.source,
          channel_label: incident.channelLabel,
          category: incident.category,
          severity: incident.severity,
          status: 'open',
          title: incident.title.slice(0, 260),
          error_code: incident.errorCode ? incident.errorCode.slice(0, 80) : null,
          sample_message: incident.message,
          sample_stack: incident.stack || null,
          sample_context_json: sql`${contextJson}::jsonb`,
          route: incident.route ? incident.route.slice(0, 240) : null,
          first_build_id: incident.buildId ? incident.buildId.slice(0, 100) : null,
          last_build_id: incident.buildId ? incident.buildId.slice(0, 100) : null,
          occurrence_count: 1,
          affected_tenants_json: sql`${JSON.stringify(tenantsList)}::jsonb`,
          affected_tenants_count: tenantsList.length,
          last_tenant_id: incident.tenantId ? incident.tenantId.slice(0, 120) : null,
          last_tenant_name: incident.tenantName ? incident.tenantName.slice(0, 200) : null,
          last_activity_type: incident.activityType ? incident.activityType.slice(0, 80) : null,
          last_user_summary: incident.userSummary ? incident.userSummary.slice(0, 200) : null,
          last_request_id: incident.requestId ? incident.requestId.slice(0, 120) : null,
          last_notified_at: opts.sendNow && opts.notifiedOk ? nowDate : null,
          last_escalated_at: opts.escalated && opts.notifiedOk ? nowDate : null,
          suppressed_since_notify: opts.sendNow ? 0 : 1,
          pending_notify: opts.sendNow && !opts.notifiedOk,
          notify_attempts: opts.sendNow ? 1 : 0,
          last_notify_error: opts.notifyError ? opts.notifyError.slice(0, 500) : null,
        })
        .onConflict((oc) => oc.column('fingerprint').doNothing())
        .execute();
      return { occurrenceCount: 1, affectedTenantsCount: tenantsList.length };
    }

    const prevTenants = Array.isArray(existing.affected_tenants_json)
      ? (existing.affected_tenants_json as string[])
      : [];
    const nextTenants =
      tenantKey && !prevTenants.includes(tenantKey) && prevTenants.length < MAX_AFFECTED_TENANTS_LIST
        ? [...prevTenants, tenantKey]
        : prevTenants;
    const nextOccurrence = Number(existing.occurrence_count || 0) + 1;
    const nextSuppressed = opts.sendNow && opts.notifiedOk ? 0 : Number(existing.suppressed_since_notify || 0) + 1;

    await db
      .updateTable('system_error_issues')
      .set({
        last_seen_at: nowDate,
        updated_at: nowDate,
        status: existing.status === 'resolved' ? 'open' : existing.status,
        severity: incident.severity,
        sample_message: incident.message,
        sample_stack: incident.stack || null,
        sample_context_json: sql`${contextJson}::jsonb`,
        last_build_id: incident.buildId ? incident.buildId.slice(0, 100) : null,
        occurrence_count: nextOccurrence,
        affected_tenants_json: sql`${JSON.stringify(nextTenants)}::jsonb`,
        affected_tenants_count: nextTenants.length,
        last_tenant_id: incident.tenantId ? incident.tenantId.slice(0, 120) : null,
        last_tenant_name: incident.tenantName ? incident.tenantName.slice(0, 200) : null,
        last_activity_type: incident.activityType ? incident.activityType.slice(0, 80) : null,
        last_user_summary: incident.userSummary ? incident.userSummary.slice(0, 200) : null,
        last_request_id: incident.requestId ? incident.requestId.slice(0, 120) : null,
        suppressed_since_notify: nextSuppressed,
        ...(opts.sendNow && opts.notifiedOk ? { last_notified_at: nowDate, pending_notify: false } : {}),
        ...(opts.sendNow && !opts.notifiedOk
          ? {
              pending_notify: true,
              notify_attempts: sql`notify_attempts + 1`,
              last_notify_error: opts.notifyError ? opts.notifyError.slice(0, 500) : 'telegram_send_failed',
            }
          : {}),
        ...(opts.escalated && opts.notifiedOk ? { last_escalated_at: nowDate } : {}),
      })
      .where('id', '=', existing.id)
      .execute();

    return { occurrenceCount: nextOccurrence, affectedTenantsCount: nextTenants.length };
  });
}

export async function runPendingIssueRetries(
  db: Kysely<Database>,
  telegramAlerts: TelegramAlertsService,
): Promise<{ retried: number; sent: number }> {
  const rows = await runWithoutTenantScope('system-error-telemetry:retry-select', () =>
    db
      .selectFrom('system_error_issues')
      .selectAll()
      .where('pending_notify', '=', true)
      .where('notify_attempts', '<', 5)
      .orderBy('last_seen_at', 'asc')
      .limit(10)
      .execute(),
  );

  let sent = 0;
  for (const row of rows) {
    const ctx = (
      row.sample_context_json && typeof row.sample_context_json === 'object' ? row.sample_context_json : {}
    ) as Record<string, unknown>;
    const html = formatSystemErrorTelegramHtml({
      incident: {
        fingerprint: row.fingerprint,
        source: row.source as SystemErrorSource,
        channelLabel: row.channel_label,
        category: row.category,
        severity: (row.severity as 'critical' | 'error' | 'warning') || 'error',
        title: row.title,
        errorCode: row.error_code,
        message: row.sample_message,
        stack: row.sample_stack,
        topFrames: Array.isArray(ctx.topFrames) ? (ctx.topFrames as string[]) : [],
        componentFrames: Array.isArray(ctx.componentFrames) ? (ctx.componentFrames as string[]) : [],
        route: row.route,
        method: typeof ctx.method === 'string' ? ctx.method : null,
        buildId: row.last_build_id,
        platform: ctx.platform as NormalizedErrorIncident['platform'],
        runtimeMode: ctx.runtimeMode as NormalizedErrorIncident['runtimeMode'],
        tenantId: row.last_tenant_id,
        tenantName: row.last_tenant_name,
        activityType: row.last_activity_type,
        machineId: typeof ctx.machineId === 'string' ? ctx.machineId : null,
        userSummary: row.last_user_summary,
        requestId: row.last_request_id,
        dbInfo: (ctx.dbInfo as NormalizedErrorIncident['dbInfo']) || undefined,
        breadcrumbs: Array.isArray(ctx.breadcrumbs)
          ? (ctx.breadcrumbs as NormalizedErrorIncident['breadcrumbs'])
          : undefined,
        occurredAtIso: new Date(row.last_seen_at).toISOString(),
      },
      occurrenceCount: Number(row.occurrence_count || 1),
      affectedTenantsCount: Number(row.affected_tenants_count || 1),
      suppressedBefore: Number(row.suppressed_since_notify || 0),
    });

    const res = await telegramAlerts.sendRawHtmlMessage(html).catch((err) => ({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    }));

    await runWithoutTenantScope('system-error-telemetry:retry-update', () =>
      db
        .updateTable('system_error_issues')
        .set(
          res.ok
            ? {
                pending_notify: false,
                last_notified_at: new Date(),
                suppressed_since_notify: 0,
                last_notify_error: null,
                updated_at: new Date(),
              }
            : {
                notify_attempts: Number(row.notify_attempts || 0) + 1,
                last_notify_error: String(res.message || 'retry_failed').slice(0, 500),
                updated_at: new Date(),
              },
        )
        .where('id', '=', row.id)
        .execute(),
    );
    if (res.ok) sent += 1;
  }

  return { retried: rows.length, sent };
}

export async function runSuppressedIssuesDigest(
  db: Kysely<Database>,
  telegramAlerts: TelegramAlertsService,
): Promise<{ sent: boolean; count: number }> {
  const rows = await runWithoutTenantScope('system-error-telemetry:digest-select', () =>
    db
      .selectFrom('system_error_issues')
      .select([
        'id',
        'fingerprint',
        'channel_label',
        'route',
        'error_code',
        'sample_message',
        'suppressed_since_notify',
        'occurrence_count',
        'affected_tenants_count',
        'last_tenant_name',
        'last_build_id',
        'sample_stack',
      ])
      .where('suppressed_since_notify', '>', 0)
      .where('pending_notify', '=', false)
      .orderBy('suppressed_since_notify', 'desc')
      .limit(30)
      .execute(),
  );

  if (rows.length === 0) return { sent: false, count: 0 };

  const html = formatSystemErrorDigestHtml(
    rows.map((r) => ({
      channelLabel: r.channel_label,
      route: r.route,
      errorCode: r.error_code,
      sampleMessage: r.sample_message,
      suppressedCount: Number(r.suppressed_since_notify || 0),
      totalCount: Number(r.occurrence_count || 0),
      affectedTenantsCount: Number(r.affected_tenants_count || 0),
      lastTenantName: r.last_tenant_name,
      fingerprint: r.fingerprint,
      buildId: r.last_build_id,
      sampleStack: r.sample_stack,
    })),
  );

  const res = await telegramAlerts.sendRawHtmlMessage(html);
  if (!res.ok) return { sent: false, count: rows.length };

  const ids = rows.map((r) => r.id);
  await runWithoutTenantScope('system-error-telemetry:digest-reset', () =>
    db
      .updateTable('system_error_issues')
      .set({
        suppressed_since_notify: 0,
        last_notified_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', 'in', ids)
      .execute(),
  );

  return { sent: true, count: rows.length };
}

export async function pruneOldSystemErrorRecords(db: Kysely<Database>, nowMs: number): Promise<void> {
  const issueCutoff = new Date(nowMs - ISSUE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const receiptCutoff = new Date(nowMs - RECEIPT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  await runWithoutTenantScope('system-error-telemetry:prune', async () => {
    await db.deleteFrom('system_error_issues').where('last_seen_at', '<', issueCutoff).execute();
    await db.deleteFrom('system_error_receipts').where('received_at', '<', receiptCutoff).execute();
  });
}
