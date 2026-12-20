-- INV-CORE6-DB-LEAST-PRIVILEGE — idempotent role setup.
-- Run ONCE as superuser, with passwords supplied via psql variables
-- from the environment (never typed into this file, never CLI args):
--   PGPASSWORD=... psql -v zs_app_pw="$ZS_APP_PW" -v zs_migrator_pw="$ZS_MIGRATOR_PW" -v zs_backup_pw="$ZS_BACKUP_PW" -f db-roles.sql
-- Switch the live .env DATABASE_USER to zs_app ONLY after verifying
-- app boot + /api/health/ready with zs_app on a staging copy; keep
-- zs_migrator for migrations and zs_backup (read-only) for dumps.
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
-- Passwords are set by the operator interactively (\password zs_app)
-- so no secret ever lands in a file or process list.
DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO zs_app, zs_migrator, zs_backup', current_database()); END $$;
GRANT USAGE ON SCHEMA public TO zs_app, zs_migrator, zs_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO zs_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO zs_app;
GRANT ALL ON ALL TABLES IN SCHEMA public TO zs_migrator;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO zs_migrator;
GRANT CREATE ON SCHEMA public TO zs_migrator;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO zs_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO zs_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO zs_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO zs_backup;
