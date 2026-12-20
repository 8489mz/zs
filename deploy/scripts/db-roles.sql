-- INV-CORE6-DB-LEAST-PRIVILEGE — idempotent role setup.
-- Run ONCE as superuser (postgres) AFTER migrations (incl. 0371) are applied:
--   sudo docker exec -i zsystems-postgres psql -v ON_ERROR_STOP=1 -U postgres -d zsystems_db < deploy/scripts/db-roles.sql
--
-- Password policy (single unified mechanism — no secrets in files or ps argv):
-- Immediately after running this script, open an interactive psql session as
-- superuser and set strong unique passwords for all three roles:
--   sudo docker exec -it zsystems-postgres psql -U postgres -d zsystems_db
--   \password zs_app
--   \password zs_migrator
--   \password zs_backup
--
-- Rollout:
--   1. Place MIGRATION_DATABASE_USER=zs_migrator and MIGRATION_DATABASE_PASSWORD=...
--      in /etc/zsystems/migrator.env (chmod 600) or backend/.env so deploys run DDL
--      as zs_migrator instead of zs_app.
--   2. Switch backend/.env DATABASE_USER=zs_app + DATABASE_PASSWORD=... ONLY after
--      verifying boot + /api/health/ready + document numbering on a staging copy.
--   3. Keep zs_backup (read-only) for dumps.
-- This script does NOT switch anything by itself.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zs_app') THEN
    CREATE ROLE zs_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zs_migrator') THEN
    CREATE ROLE zs_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zs_backup') THEN
    CREATE ROLE zs_backup LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
ALTER ROLE zs_app WITH NOSUPERUSER NOBYPASSRLS;
ALTER ROLE zs_migrator WITH NOSUPERUSER NOBYPASSRLS;
ALTER ROLE zs_backup WITH NOSUPERUSER NOBYPASSRLS;

-- Explicit DDL hardening across all PostgreSQL versions: prevent non-migrator
-- roles (including zs_app via PUBLIC) from creating objects in schema public.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO zs_app, zs_migrator, zs_backup', current_database()); END $$;
GRANT USAGE ON SCHEMA public TO zs_app, zs_migrator, zs_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO zs_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO zs_app;
GRANT ALL ON ALL TABLES IN SCHEMA public TO zs_migrator;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO zs_migrator;
GRANT CREATE ON SCHEMA public TO zs_migrator;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO zs_backup;

-- Kysely bookkeeping tables, explicit and conditional (absent on a fresh
-- database until the first migrator run creates them as zs_migrator):
-- the migrator owns/runs list+run+revert, zs_app may only read the applied
-- list. Deploy #619 died in migration:list with empty stdout because the
-- runner fell back to zs_app without a usable grant on kysely_migration;
-- re-granting here on every self-heal keeps the read path proven, while
-- CREATE/DDL stays migrator-only.
DO $$
BEGIN
  IF to_regclass('public.kysely_migration') IS NOT NULL THEN
    GRANT ALL ON TABLE public.kysely_migration TO zs_migrator;
    GRANT SELECT ON TABLE public.kysely_migration TO zs_app;
  END IF;
  IF to_regclass('public.kysely_migration_lock') IS NOT NULL THEN
    GRANT ALL ON TABLE public.kysely_migration_lock TO zs_migrator;
  END IF;
END $$;

-- Future objects created by either the superuser or zs_migrator automatically
-- grant DML/sequence access to zs_app and read-only access to zs_backup.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO zs_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO zs_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO zs_backup;
-- Tables/sequences the superuser creates later (e.g. a backup restore
-- recreating kysely_migration as postgres) must stay migratable and
-- listable by zs_migrator without waiting for the next self-heal.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO zs_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO zs_migrator;
ALTER DEFAULT PRIVILEGES FOR ROLE zs_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO zs_app;
ALTER DEFAULT PRIVILEGES FOR ROLE zs_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO zs_app;
ALTER DEFAULT PRIVILEGES FOR ROLE zs_migrator IN SCHEMA public GRANT SELECT ON TABLES TO zs_backup;
