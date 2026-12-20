import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateEnv } from '../../src/config/env.schema';
import { resolveDatabaseConfigFromEnv } from '../../src/database/migration-runner';
import { SessionsController } from '../../src/modules/sessions/sessions.controller';

/*
 * Item 6 (closure 2026-12-20): session cookies are Secure + HttpOnly
 * by default in cloud production; the only exception is LAN/Desktop
 * (SELF_CONTAINED/LOCAL_PILOT on a loopback/RFC1918/.local host over
 * plain HTTP), where HttpOnly still holds and cloud never relaxes.
 */

const cloudProdBase = {
  NODE_ENV: 'production',
  APP_MODE: 'CLOUD_SAAS',
  DATABASE_HOST: 'db.example.com',
  DATABASE_PORT: '5432',
  DATABASE_NAME: 'app',
  DATABASE_USER: 'user',
  DATABASE_PASSWORD: 'db-password-value',
  DATABASE_SSL: 'true',
  DATABASE_SSL_REJECT_UNAUTHORIZED: 'true',
  CORS_ORIGINS: 'https://app.example.com',
  SMTP_HOST: 'smtp.example.com',
  MAIL_FROM_EMAIL: 'no-reply@example.com',
  TENANT_ID: 'tenant-a',
  ACCOUNT_ID: 'account-a',
  SESSION_CSRF_SECRET: 'csrf-secret-value-01234567890123456789012',
};

type CookieOptions = { httpOnly: boolean; secure: boolean; sameSite: string };

function controllerFor(values: Record<string, unknown>): SessionsController {
  const config = { get: (key: string) => values[key] };
  return new SessionsController({} as never, {} as never, config as never, {} as never, {} as never, {} as never);
}

function cookieOptions(controller: SessionsController, host: string): CookieOptions {
  const req = { headers: { host } };
  return (controller as unknown as { cookieOptions: (e: Date, r: unknown) => CookieOptions }).cookieOptions(
    new Date(Date.now() + 60_000),
    req,
  );
}

function main(): void {
  // Default: cloud production with SESSION_COOKIE_SECURE unset is Secure.
  assert.equal(validateEnv({ ...cloudProdBase }).SESSION_COOKIE_SECURE, true);
  // Explicit true is accepted; explicit false is refused, not downgraded.
  assert.equal(validateEnv({ ...cloudProdBase, SESSION_COOKIE_SECURE: 'true' }).SESSION_COOKIE_SECURE, true);
  assert.throws(
    () => validateEnv({ ...cloudProdBase, SESSION_COOKIE_SECURE: 'false' }),
    /SESSION_COOKIE_SECURE must be true in CLOUD_SAAS production mode/,
  );

  // Deploy #623: that same explicit false must NOT kill
  // migration:list - the migration runner mints no cookies, so
  // resolving its DB config ignores the cookie flag (validation
  // copy only) while app startup above still refuses it. The
  // deploy script separately repairs the server .env to true.
  const migrationEnv: Record<string, string> = {
    ...cloudProdBase,
    SESSION_COOKIE_SECURE: 'false',
    SESSION_COOKIE_SAME_SITE: 'none',
    MIGRATION_DATABASE_USER: 'zs_migrator',
    MIGRATION_DATABASE_PASSWORD: 'migrator-password-value',
  };
  const clearedKeys = [
    'PORT',
    'HOST',
    'PORTABLE_MODE',
    'IS_ELECTRON',
    'ALLOW_SESSION_ID_HEADER',
    'SESSION_COOKIE_DOMAIN',
    'STOREFRONT_ROOT_DOMAIN',
    'DATABASE_SSL_MODE',
    'PGSSLMODE',
    'ERROR_TRACKING_ENABLED',
    'OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET',
  ];
  const savedEnv = new Map<string, string | undefined>();
  for (const key of [...Object.keys(migrationEnv), ...clearedKeys]) savedEnv.set(key, process.env[key]);
  try {
    for (const key of clearedKeys) delete process.env[key];
    Object.assign(process.env, migrationEnv);
    const dbConfig = resolveDatabaseConfigFromEnv();
    assert.equal(dbConfig.host, 'db.example.com');
    assert.equal(dbConfig.user, 'zs_migrator', 'migration config resolves despite SESSION_COOKIE_SECURE=false');
    assert.equal(
      process.env.SESSION_COOKIE_SECURE,
      'false',
      'migration config must not mutate the real env - app startup still sees and refuses false',
    );
    assert.throws(
      () => validateEnv({ ...process.env }),
      /SESSION_COOKIE_SECURE must be true/,
      'app startup validation still refuses the unrepaired env',
    );
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  // LAN/Desktop exception at the env level: SELF_CONTAINED production
  // may run non-Secure for plain-HTTP shop LANs.
  const desktop = validateEnv({
    ...cloudProdBase,
    APP_MODE: 'SELF_CONTAINED',
    DATABASE_HOST: 'localhost',
    SESSION_COOKIE_SECURE: 'false',
  });
  assert.equal(desktop.SESSION_COOKIE_SECURE, false);

  // Cookie options actually minted: cloud = Secure + HttpOnly, even
  // when the Host header claims a LAN address.
  const cloud = controllerFor({
    APP_MODE: 'CLOUD_SAAS',
    SESSION_COOKIE_SECURE: true,
    SESSION_COOKIE_SAME_SITE: 'strict',
  });
  for (const host of ['app.example.com', '192.168.1.50:3001', 'localhost:3001']) {
    const opts = cookieOptions(cloud, host);
    assert.equal(opts.secure, true, `cloud cookie must stay Secure for host ${host}`);
    assert.equal(opts.httpOnly, true, `cloud cookie must stay HttpOnly for host ${host}`);
  }

  // Desktop LAN exception: non-Secure + Lax so plain-HTTP LAN login
  // works, HttpOnly still holds; a public host gets no relaxation.
  const desktopController = controllerFor({
    APP_MODE: 'SELF_CONTAINED',
    SESSION_COOKIE_SECURE: true,
    SESSION_COOKIE_SAME_SITE: 'strict',
  });
  const lan = cookieOptions(desktopController, '192.168.1.50:3001');
  assert.equal(lan.secure, false, 'desktop LAN cookie is the documented non-Secure exception');
  assert.equal(lan.httpOnly, true, 'desktop LAN cookie stays HttpOnly');
  assert.equal(lan.sameSite, 'lax');
  const loopback = cookieOptions(desktopController, '127.0.0.1:3001');
  assert.equal(loopback.secure, false);
  assert.equal(loopback.httpOnly, true);
  const publicHost = cookieOptions(desktopController, 'shop.example.com');
  assert.equal(publicHost.secure, true, 'desktop public host keeps Secure');
  assert.equal(publicHost.httpOnly, true);

  // CI wiring: this spec runs in the critical matrix.
  const specs = (
    JSON.parse(readFileSync(resolve(__dirname, '../../scripts/critical-specs.json'), 'utf8')) as { specs: string[] }
  ).specs;
  assert.ok(
    specs.includes('test/critical/session-cookie-secure-default.spec.ts'),
    'this spec must be wired into critical-specs.json',
  );

  console.log('session-cookie-secure-default.spec: ok');
}

main();
