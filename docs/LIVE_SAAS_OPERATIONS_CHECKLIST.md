# Live SaaS Operations Checklist

This document provides a single source of truth for Cloud SaaS deployment, operations, monitoring, and emergency procedures on Oracle Cloud VPS.

## 1. Production Environment Safety Checklist

Before deploying or scaling the SaaS offering, verify the environment (`.env` or server variables) adheres to the following constraints.

> [!WARNING]
> Dev configuration in production can lead to severe security breaches. Ensure the values below are exactly as stated.

- [x] `APP_MODE=CLOUD_SAAS`: Enforces cloud-only rules and disables local portable scripts (e.g., PowerShell updates).
- [x] `NODE_ENV=production`: Enables optimizations and production-level logging.
- [x] `ALLOW_SESSION_ID_HEADER=false`: Prevents bypassing cookie security using direct header injection.
- [x] `ENABLE_BOOTSTRAP_ADMIN=false`: (Important!) Disable the bootstrap seeder. If it was enabled initially, turn it off.
- [x] `ALLOW_BOOTSTRAP_ADMIN_IN_PRODUCTION=false`: Prevents accidental or forced re-seeding of the root owner in production.
- [x] `PUBLIC_TRIAL_DEBUG_CREDENTIALS=false`: Ensures temporary passwords are not returned in the API response payload.
- [x] `SESSION_COOKIE_SECURE=true`: Only allows cookies over HTTPS.
- [x] `SESSION_COOKIE_SAME_SITE=lax`: the app and its API share one host (`app.zsystemai.com`), so `lax` is enough for top-level navigation and the CSRF token covers cross-site requests. **`SESSION_COOKIE_DOMAIN` must stay empty (host-only).** Scoping the session cookie to the root domain would send it to every store subdomain, which runs merchant-controlled content — the app refuses to start with that combination (invariant F38 / SF-10).
- [x] `DATABASE_SSL=false`: (Or `true` if connecting to external DB over SSL. On Oracle VPS running local PostgreSQL, SSL can be false).

## 2. Database Connection and Operations Review (Oracle Cloud VPS)

- **Connection**: Verified. Configured via `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USER`, `DATABASE_PASSWORD` or `DATABASE_URL`.
- **Log Safety**: Database connection strings are properly sanitized in `database.module.ts` and `Kysely` logs are disabled (`DATABASE_LOGGING=false`).
- **Data Isolation**: All access is strictly gated by `tenant_id` at the service layer, validated via `SessionAuthGuard`.
- **High-Performance Caching**: Session auth context and tenant SaaS plan features are cached in memory via `AuthCacheService` to prevent connection pool exhaustion.

## 3. Server Deployment Steps

Currently, CI/CD relies on GitHub Actions for build checks (`ci-full.yml`), with deployment on the Oracle Cloud VPS.

### Manual / Semi-Automated Deployment Flow:
1. SSH into the Oracle Cloud VPS.
2. Navigate to the application root.
3. Pull the latest `main` branch.
4. Run `npm ci` in `backend` and `frontend`.
5. Run `npm run build` in both directories.
6. Run `npm run migration:run` in `backend` to update the PostgreSQL schema safely.
7. Restart the Node process via PM2 (e.g., `pm2 restart api`).

> [!NOTE]
> Consider setting up a fully automated CD pipeline using `appleboy/ssh-action` to trigger this sequence on merge to `main`.

## 4. Tenant Lifecycle Verification Checklist

Whenever releasing a major update to the SaaS billing engine, run a manual or automated smoke test against a dedicated test tenant (e.g., `live-verification-test`). **Never test on real customer tenants.**

- [ ] **Signup**: Trigger `/api/public/trial-signup`. Verify the tenant is created, the owner is seeded, and an email is dispatched.
- [ ] **Login**: Authenticate and confirm access.
- [ ] **SaaS Plans**: Verify Platform Admin can view and create pricing plans in the SaaS Admin dashboard.
- [ ] **SaaS Activation**: Use the SaaS Admin dashboard to assign a paid plan to the tenant, specifying duration and recording the initial payment.
- [ ] **SaaS Renewal**: Test renewing the tenant subscription and verify the end date is extended correctly.
- [ ] **Tenant Details & Timeline**: Click on a tenant's name in the SaaS Admin dashboard. Verify the modal displays correct tenant details and timeline events (e.g. activation, login success/failure).
- [ ] **Expiry**: Manually update the `ends_at` date in the database or via API to an expired date.
- [ ] **Grace Period Check**: Verify login still works if within `SAAS_DEFAULT_GRACE_DAYS`.
- [ ] **Lockout Check**: Shift the `ends_at` date past the grace period. Verify login is blocked with `SubscriptionExpired` or `PaymentRequired`.
- [ ] **Suspension**: Manually set status to `suspended` and verify immediate lockout.

The CI integration tests exercise local trial signup and the tenant lifecycle with disposable tenants, then remove them. The unchecked items above still require a separate production-like UAT run; console-mode mail in CI does not prove SMTP delivery.

## 5. Offline Updates in Cloud Mode

- The endpoints `/api/local-updates/apply` and `/api/local-updates/apply-local-zip` are protected by `OfflineUpdatesProtectedController`.
- They are hardcoded to throw `BadRequestException` if `APP_MODE` is not `SELF_CONTAINED` or `PORTABLE_MODE=true`.
- PowerShell scripts (`ApplyAndRestart.ps1`) are never spawned in `CLOUD_SAAS`.

## 6. Backup and Restore Strategy

#### Database Backups (Oracle Cloud VPS PostgreSQL)
For SaaS, automated PostgreSQL dumps and block volume backups are the primary disaster recovery mechanisms:
- Daily automatic backups using `pg_dump` scheduled via cron / systemd.
- Automated block volume backups via Oracle Cloud Infrastructure (OCI) dashboard.
- Restore operations are performed via `psql < backup.sql` or OCI volume restoration.

### Application Backups (ZIP Exports)
- The application's local `SettingsBackupService` exports ZIP backups.
- In SaaS mode, this allows tenants to export their *own* data for peace of mind.
- In-app restore tool is primarily intended for migrating data into a local Portable environment.

## 7. Emergency Rollback Procedures

If a deployment breaks the production SaaS:
1. Identify the last stable commit.
2. SSH into the Oracle Cloud VPS.
3. `git checkout <stable-commit-hash>`
4. `npm ci` and `npm run build`.
5. Restart PM2.
6. If the database schema was modified destructively, restore from the nearest PostgreSQL dump prior to the deployment.

## 8. Remaining Risks and Recommendations Before Public Launch

1. **Bootstrap Admin Enabled in Prod**: Ensure `ENABLE_BOOTSTRAP_ADMIN=false` in production to prevent accidental admin resets.
2. **Automated CD**: Oracle VPS deployment follows successful CI on a push to `main`. Verify the `ORACLE_SSH_KNOWN_HOSTS` secret and monitor the deployment and health check; see `docs/DEPLOYMENT_PIPELINE.md`.
3. **SMTP Verification**: If SMTP fails, the current public trial signup throws an error. Ensure robust SMTP credentials are in place to prevent signup blocking.

## 9. Production Env Migration Checklist

When migrating to a new domain or environment, ensure you use the securely tracked backend/.env.production.example template.

- **Never commit the real .local.env or .production.env to Git.** They are properly ignored.
- When changing domains, update:
  - CORS_ORIGINS (e.g. https://new-app.com)
  - SESSION_COOKIE_DOMAIN (e.g. .new-app.com)
  - APP_LOGIN_URL (e.g. https://new-app.com/login)
  - Frontend VITE_API_BASE_URL (points to the new API)
- **Do not change DB credentials** unless the database itself has moved.
- After migration, perform the following validation checks:
  - Successful Login via Frontend (validates CORS + Cookies).
  - Stateful Operations (validates CSRF protection works cross-subdomain/domain).
  - /health/live and /health/ready check.

## 10. Database Connection Pooling & In-Memory Caching

For scalable SaaS operations, connections to PostgreSQL are managed properly to avoid exhausting database connection limits:

- **In-Memory Auth & SaaS Caching:** Session authentication contexts, tenant permissions, and plan features are cached in memory (`AuthCacheService`) with a 60s TTL, eliminating 2–3 database queries per request and preventing pool exhaustion.
- **App Runtime Connection (Pooled):** The main application runtime connects to PostgreSQL via connection pooling.
- **Recommended Env Vars:**
  - `DATABASE_POOL_MAX=20` (Adjust based on server RAM and number of running Node instances)
  - `DATABASE_POOL_IDLE_TIMEOUT_MS=10000`
  - `DATABASE_POOL_CONNECTION_TIMEOUT_MS=10000`
- **Troubleshooting Connection Errors:** If you see `timeout` or `too many clients` errors in Kysely logs, ensure your Node instances aren't exceeding `max_connections` in `postgresql.conf`. Verify `DATABASE_POOL_MAX` is appropriately scaled across your PM2 cluster.

## 11. Monitoring and Alerts

For a Cloud SaaS environment, proactive monitoring is critical to detect and resolve issues before they affect multiple tenants.

### Health Check URLs
- **Liveness (/api/health/live):** Returns 200 OK if the Node.js process is running. Suitable for uptime monitoring (e.g., UptimeRobot, Pingdom). Does not query the database.
- **Readiness (/api/health/ready):** Returns 200 OK only if the application is ready to accept traffic and the database connection is healthy. Suitable for load balancer routing or Kubernetes readiness probes.

### What to Monitor & Alert Thresholds
- **Uptime Monitor:** Ping /api/health/live every 1 minute. Alert if down for >2 minutes.
- **Database Health:** Ping /api/health/ready every 1 minute. Alert if down for >2 minutes.
- **Error Tracking (Sentry):** Use SENTRY_DSN and ERROR_TRACKING_ENABLED=true to capture unhandled exceptions automatically. Set an alert if the error rate exceeds 1% of total requests or if a critical boot error occurs.

### Where to Find Logs
- **Hostinger Logs:** If using PM2, logs are usually viewed via pm2 logs api.
- **File Logs:** The system logger (pino) writes warnings and errors to  ackend/logs/system-errors.log.
- **Support Bundle:** A UI button is available in the Backup & Restore settings section allowing Platform Admins to download a secure zip containing redacted logs, status markers, and health snapshots. (Redacts passwords, tokens, connection strings, etc.)

### What NOT to Log
- Never log plain text passwords, session tokens, or JWTs. The logger has basic redaction, but avoid passing sensitive objects to logger.info() directly.

## 12. Deployment Procedure (Manual/Hostinger)

Currently, backend deployment on Hostinger is **Manual** via SSH. Frontend deployment is automated via GitHub Actions (FTP).

### Backend Deployment Steps:
1. **Backup:** Take a database backup (via `pg_dump` or OCI volume snapshot) before any major release.
2. **Pull Code:** SSH into Hostinger, navigate to the backend directory, and run \`git pull origin main\`.
3. **Install Dependencies:** If \`package.json\` changed, run \`npm ci\`.
4. **Build:** Run \`npm run build\` to compile TypeScript.
5. **Run Migrations (CRITICAL):** Run \`npm run migration:run\`. If it fails, **DO NOT** restart the API.
6. **Restart Backend:** Run \`pm2 restart api\` (or the respective PM2 process name).

### Post-Deploy Smoke Test
- Check Liveness: \`/api/health/live\` should return 200.
- Check Readiness: \`/api/health/ready\` should return 200.
- Login Test: Open the frontend and log in as an existing tenant.
- SaaS Admin Test: Verify the platform admin dashboard loads without errors.

## 13. Production Rollback Procedure

If a deployment breaks the production environment:

1. **Revert Git Commit:** SSH into Hostinger and run \`git checkout <last-stable-commit-hash>\` (or revert the merge commit in GitHub).
2. **Rebuild:** Run \`npm ci\` and \`npm run build\`.
3. **Database Migrations (WARNING):** 
   - We **DO NOT** automatically rollback database migrations, as destructive down-migrations can lead to data loss.
   - If a migration caused the issue, analyze if the code can be rolled back without breaking the schema. If the schema change broke the old code, you must either write a patch forward or restore the database from the pre-deploy backup.
4. **Restart Backend:** \`pm2 restart api\`.
5. **Analyze Logs:** Generate a support bundle or check \`pm2 logs api\` to find the root cause of the failure.

## 14. Manual Deployment Risks & Future CD Automation

- **Risks of Manual Backend Deploy:** Human error (forgetting to build, skipping migrations, or running migrations on the wrong environment).
- **Future CD:** Backend deployments should eventually be automated via GitHub Actions (e.g., using SSH Appleboy action or Hostinger VPS webhooks) to ensure atomic deployments and migration safety.

### Sentry Error Tracking
- Sentry is configured for backend and frontend but is **disabled by default**.
- Production activation requires setting `ERROR_TRACKING_ENABLED=true` (backend) or `VITE_ERROR_TRACKING_ENABLED=true` (frontend) and providing the respective `DSN` in the environment variables.
- To keep it lightweight and secure, tracing, session replay, and profiling are disabled by default (rates set to 0).
- No secrets (passwords, tokens, DB connection strings, cookies, auth headers) will be sent due to built-in redaction logic.
- Source map uploads are postponed unless done with secure CI secrets.
